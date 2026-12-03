"""Read-only, PII-free AI performance, stage timing, edit accounting, and audit metrics."""
from collections import Counter, defaultdict
import json

from ocr_pool.workflow import read
from .crf import CRF_ORIGINS, crf_edit_summary
from .store import EDITABLE, HUMAN_ROLES, now


def _safe_read_json(path):
    if path is None or not path.is_file():
        return None
    try:
        return read(path)
    except (OSError, ValueError):
        return None


def _avg(values):
    nums = [float(v) for v in values if isinstance(v, (int, float))]
    return round(sum(nums) / len(nums), 2) if nums else None


def _actor_role(payload):
    for key in ('reviewer', 'created_by', 'confirmed_by', 'submitted_by'):
        actor = payload.get(key)
        if isinstance(actor, dict) and actor.get('declared_role'):
            return actor['declared_role']
    req = payload.get('request')
    if isinstance(req, dict):
        actor = req.get('reviewer')
        if isinstance(actor, dict) and actor.get('declared_role'):
            return actor['declared_role']
    return None


def _sanitize_audit_summary(kind, payload):
    """Extract only non-PII counts, codes, durations, and model/engine metadata."""
    if kind == 'patient_intake_created':
        return dict(
            registry_code=payload.get('registry_code'),
            engine=payload.get('engine'),
            expected_files=payload.get('expected_files'),
        )
    if kind == 'patient_intake_image_uploaded':
        return dict(
            file_id=payload.get('file_id'),
            size=payload.get('size'),
        )
    if kind == 'patient_intake_queued':
        return dict(retry=bool(payload.get('retry')))
    if kind == 'patient_intake_completed':
        return dict(
            package_id=payload.get('package_id'),
            revision=payload.get('revision'),
            engine=payload.get('engine'),
            model=payload.get('model'),
            ocr_duration_ms=payload.get('ocr_duration_ms'),
            deid_duration_ms=payload.get('deid_duration_ms'),
            ai_extraction_duration_ms=payload.get('ai_extraction_duration_ms'),
            total_duration_ms=payload.get('total_duration_ms'),
            deid_blocked_count=payload.get('deid_blocked_count', 0),
            no_content_count=payload.get('no_content_count', 0),
            ocr_agreement=payload.get('ocr_agreement'),
        )
    if kind == 'patient_intake_failed':
        return dict(status=payload.get('status'))
    if kind == 'case_created':
        return dict(
            registry_code=payload.get('registry_code'),
            study_id=payload.get('study_id'),
        )
    if kind == 'document_identity_confirmed' or kind == 'document_identity_revoked':
        return dict(
            document_id=payload.get('document_id'),
            identity_status=payload.get('identity_status'),
        )
    if kind == 'review_decision_recorded':
        before = payload.get('before') or {}
        after = payload.get('after') or {}
        changed = sorted(k for k in EDITABLE if before.get(k) != after.get(k))
        return dict(
            action=payload.get('action'),
            field_id=payload.get('field_id'),
            component=payload.get('component'),
            verification_level=payload.get('verification_level'),
            changed_attributes=changed,
        )
    if kind == 'patient_review_batch_recorded':
        receipt = payload.get('receipt') or {}
        return dict(
            action=receipt.get('action'),
            counts=receipt.get('counts'),
            verification_level=receipt.get('verification_level'),
        )
    if kind == 'crf_suggestions_generated':
        return dict(
            model=payload.get('model'),
            prompt_version=payload.get('prompt_version'),
            duration_ms=payload.get('duration_ms'),
            counts=payload.get('counts'),
        )
    if kind == 'crf_form_reviewed':
        summary = payload.get('edit_summary')
        if not isinstance(summary, dict):
            summary = crf_edit_summary(payload.get('values'))
        return dict(edit_summary=summary)
    return {}


def _intake_entry(store, job, intakes=None):
    job_id = job['job_id']
    uploaded = 0
    if store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='patient_intake_files'").fetchone():
        uploaded = store.db.execute(
            'SELECT COUNT(*) FROM patient_intake_files WHERE job_id=?', (job_id,)
        ).fetchone()[0]

    timings = job.get('stage_timings') if isinstance(job.get('stage_timings'), dict) else {}
    health = workflow = provenance = None
    if intakes is not None and job.get('output'):
        try:
            out_dir = intakes.path(job_id) / job['output']
            health = _safe_read_json(out_dir / 'api-health.json')
            workflow = _safe_read_json(out_dir / 'workflow.json')
            provenance = _safe_read_json(out_dir / 'provenance.json')
        except ValueError:
            pass

    stages = (workflow or {}).get('stages') or {}
    stage_durations = dict(timings.get('stage_durations_ms') or {})
    for k in ('gemini_privacy', 'local_source_dates', 'outgoing_privacy_check', 'gemini_extract', 'gemini_bundle'):
        if k not in stage_durations and isinstance(stages.get(k), dict):
            d = stages[k].get('duration_ms')
            if isinstance(d, (int, float)):
                stage_durations[k] = round(float(d), 2)

    ocr_ms = job.get('ocr_duration_ms')
    if ocr_ms is None:
        ocr_ms = timings.get('ocr_duration_ms', stage_durations.get('local_source_dates'))
    deid_ms = job.get('deid_duration_ms')
    if deid_ms is None:
        deid_ms = timings.get('deid_duration_ms')
        if deid_ms is None:
            parts = [stage_durations.get('gemini_privacy'), stage_durations.get('outgoing_privacy_check'),
                     stage_durations.get('privacy_proposal')]
            nums = [float(v) for v in parts if isinstance(v, (int, float))]
            deid_ms = round(sum(nums), 2) if nums else None
    ai_ms = job.get('ai_extraction_duration_ms')
    if ai_ms is None:
        ai_ms = timings.get('ai_extraction_duration_ms', stage_durations.get('gemini_extract'))
    total_ms = job.get('total_duration_ms')
    if total_ms is None:
        total_ms = timings.get('total_duration_ms') or (workflow or {}).get('total_duration_ms')

    agreement = timings.get('ocr_agreement') or (health or {}).get('ocr_agreement') or dict(
        match=0, mismatch=0, unchecked=0, disagreements=0
    )
    model = timings.get('model') or (health or {}).get('model') or (provenance or {}).get('api_model_requested')
    deid_blocked = timings.get('deid_blocked_count')
    if deid_blocked is None:
        deid_blocked = int((health or {}).get('deid_blocked') or 0)
    no_content = timings.get('no_content_count')
    if no_content is None:
        no_content = int((health or {}).get('no_content') or 0)

    return dict(
        job_id=job_id,
        case_id=job.get('case_id'),
        registry_code=job.get('registry_code'),
        status=job.get('status'),
        engine=job.get('engine'),
        model=model,
        attempt=job.get('attempt', 0),
        expected_files=job.get('expected_files', 0),
        uploaded_files=uploaded,
        created_at_utc=job.get('created_at_utc'),
        started_at_utc=job.get('started_at_utc'),
        completed_at_utc=job.get('completed_at_utc'),
        ocr_duration_ms=ocr_ms,
        deid_duration_ms=deid_ms,
        ai_extraction_duration_ms=ai_ms,
        total_duration_ms=total_ms,
        stage_durations_ms=stage_durations,
        deid_blocked_count=int(deid_blocked or 0),
        no_content_count=int(no_content or 0),
        sent_count=timings.get('sent_count') if timings.get('sent_count') is not None else (health or {}).get('sent'),
        failed_count=timings.get('failed_count') if timings.get('failed_count') is not None else (health or {}).get('failed'),
        not_sent_time_limit_count=(timings.get('not_sent_time_limit_count')
                                   if timings.get('not_sent_time_limit_count') is not None
                                   else (health or {}).get('not_sent_time_limit')),
        ocr_agreement=agreement,
        observations=job.get('observations', 0),
        metadata=job.get('metadata', 0),
        specimens=job.get('specimens', 0),
        issues=job.get('issues', 0),
    )


def compute_ai_performance_metrics(store, *, case_id=None, intakes=None, audit_limit=200):
    """Compute strictly PII-free AI performance, timing, edit, and audit metrics."""
    if case_id is not None:
        row = store.db.execute('SELECT payload FROM registry_cases WHERE case_id=?', (case_id,)).fetchone()
        if not row:
            raise KeyError('Unknown registry case')
        cases_raw = [json.loads(row[0])]
    else:
        cases_raw = [json.loads(r[0]) for r in store.db.execute('SELECT payload FROM registry_cases ORDER BY registry_code')]

    intake_jobs = store.intake_records(case_id=case_id)
    intake_entries = [_intake_entry(store, job, intakes=intakes) for job in intake_jobs]
    job_to_case = {entry['job_id']: entry['case_id'] for entry in intake_entries if entry.get('case_id')}

    # Map current document assignments (document_id -> latest confirmed case_id)
    doc_assignments = {}
    for row in store.db.execute('SELECT payload FROM document_identity_events ORDER BY sequence'):
        item = json.loads(row[0])
        doc_assignments[item['document_id']] = item
    doc_to_case = {
        did: item['case_id'] for did, item in doc_assignments.items()
        if item.get('identity_status') == 'confirmed' and item.get('case_id')
    }
    case_docs = defaultdict(set)
    for did, cid in doc_to_case.items():
        case_docs[cid].add(did)

    # Latest revision per package_id for observation totals
    latest_rev = {}
    for pid, rev in store.db.execute('SELECT package_id, revision FROM packages'):
        latest_rev[pid] = max(rev, latest_rev.get(pid, 0))

    obs_by_case = defaultdict(set)
    for pid, rev in latest_rev.items():
        for obs_id, doc_id in store.db.execute(
            'SELECT po.observation_id, o.document_id '
            'FROM package_observations po '
            'JOIN observations o ON o.observation_id = po.observation_id '
            'WHERE po.package_id=? AND po.revision=?',
            (pid, rev),
        ):
            cid = doc_to_case.get(doc_id)
            if cid and (case_id is None or cid == case_id):
                obs_by_case[cid].add((pid, rev, obs_id))

    # Latest human review decision per (package_id, revision, observation_id)
    latest_human_review = {}
    for row in store.db.execute('SELECT payload FROM review_decisions ORDER BY sequence'):
        rev_item = json.loads(row[0])
        if (rev_item.get('reviewer') or {}).get('declared_role') in HUMAN_ROLES:
            key = (rev_item['package_id'], rev_item['revision'], rev_item['observation_id'])
            latest_human_review[key] = rev_item

    case_obs_actions = defaultdict(Counter)
    case_field_hotspots = defaultdict(Counter)
    for key, rev_item in latest_human_review.items():
        did = rev_item.get('document_id')
        cid = doc_to_case.get(did)
        if not cid or (case_id is not None and cid != case_id):
            continue
        if rev_item.get('case_id') and rev_item.get('case_id') != cid:
            continue
        if key not in obs_by_case.get(cid, set()):
            continue
        action = rev_item.get('action')
        case_obs_actions[cid][action] += 1
        if action == 'correct' and rev_item.get('field_id'):
            case_field_hotspots[cid][rev_item['field_id']] += 1

    # CRF suggestion generation and form review events
    latest_crf_suggestions = {}
    latest_crf_review = {}
    for row in store.db.execute("SELECT kind, created_at_utc, payload FROM audit_events WHERE kind IN ('crf_suggestions_generated', 'crf_form_reviewed') ORDER BY sequence DESC"):
        kind, _, raw_payload = row
        payload = json.loads(raw_payload)
        cid = payload.get('case_id')
        if not cid or (case_id is not None and cid != case_id):
            continue
        if kind == 'crf_suggestions_generated' and cid not in latest_crf_suggestions:
            latest_crf_suggestions[cid] = payload
        elif kind == 'crf_form_reviewed' and cid not in latest_crf_review:
            latest_crf_review[cid] = payload

    intakes_by_case = defaultdict(list)
    for entry in intake_entries:
        if entry.get('case_id'):
            intakes_by_case[entry['case_id']].append(entry)

    case_summaries = []
    total_obs = total_accepted = total_corrected = total_rejected = 0
    total_crf_reviewed = 0
    total_crf_origins = {origin: 0 for origin in CRF_ORIGINS}
    total_crf_edits = 0

    for case in cases_raw:
        cid = case['case_id']
        c_intakes = intakes_by_case.get(cid, [])
        completed_c_intakes = [i for i in c_intakes if i['status'] == 'completed']
        latest_intake = c_intakes[0] if c_intakes else None

        actions = case_obs_actions[cid]
        accepted = actions['accept']
        corrected = actions['correct']
        rejected = actions['reject']
        clarification = actions['needs_clarification']
        withdrawn = actions['withdraw']
        obs_total = len(obs_by_case[cid])
        reviewed_count = accepted + corrected + rejected
        pending = max(0, obs_total - (accepted + corrected + rejected + clarification + withdrawn))
        acc_rate = round(accepted / reviewed_count, 4) if reviewed_count > 0 else None

        total_obs += obs_total
        total_accepted += accepted
        total_corrected += corrected
        total_rejected += rejected

        sugg = latest_crf_suggestions.get(cid)
        rev = latest_crf_review.get(cid)
        if rev:
            total_crf_reviewed += 1
            edit_summary = rev.get('edit_summary')
            if not isinstance(edit_summary, dict):
                edit_summary = crf_edit_summary(rev.get('values'))
            origin_counts = dict(edit_summary.get('origin_counts') or {})
            for origin in CRF_ORIGINS:
                total_crf_origins[origin] += int(origin_counts.get(origin, 0))
            crf_edit_count = int(edit_summary.get('edited_slots', 0))
            total_crf_edits += crf_edit_count
            crf_metrics = dict(
                reviewed=True,
                reviewed_at=rev.get('reviewed_at'),
                model=(sugg or {}).get('model'),
                suggestions_duration_ms=(sugg or {}).get('duration_ms'),
                suggestions_kept=((sugg or {}).get('counts') or {}).get('kept'),
                origin_counts=origin_counts,
                edit_count=crf_edit_count,
                ai_proposed_slots=edit_summary.get('ai_proposed_slots', 0),
                ai_accepted_slots=edit_summary.get('ai_accepted_slots', 0),
                ai_overridden_slots=edit_summary.get('ai_overridden_slots', 0),
                edited_slot_codes=edit_summary.get('edited_slot_codes', []),
            )
        else:
            crf_metrics = dict(
                reviewed=False,
                reviewed_at=None,
                model=(sugg or {}).get('model'),
                suggestions_duration_ms=(sugg or {}).get('duration_ms'),
                suggestions_kept=((sugg or {}).get('counts') or {}).get('kept'),
                origin_counts={origin: 0 for origin in CRF_ORIGINS},
                edit_count=0,
                ai_proposed_slots=0,
                ai_accepted_slots=0,
                ai_overridden_slots=0,
                edited_slot_codes=[],
            )

        case_summaries.append(dict(
            case_id=cid,
            registry_code=case.get('registry_code'),
            study_id=case.get('study_id'),
            created_at_utc=case.get('created_at_utc'),
            intake_count=len(c_intakes),
            completed_intake_count=len(completed_c_intakes),
            latest_engine=latest_intake.get('engine') if latest_intake else None,
            latest_model=(latest_intake.get('model') if latest_intake else None) or crf_metrics['model'],
            timings=dict(
                ocr_duration_ms=_avg([i['ocr_duration_ms'] for i in completed_c_intakes]),
                deid_duration_ms=_avg([i['deid_duration_ms'] for i in completed_c_intakes]),
                ai_extraction_duration_ms=_avg([i['ai_extraction_duration_ms'] for i in completed_c_intakes]),
                total_duration_ms=_avg([i['total_duration_ms'] for i in completed_c_intakes]),
            ),
            observation_metrics=dict(
                total=obs_total,
                pending=pending,
                accepted_unchanged=accepted,
                corrected=corrected,
                rejected=rejected,
                needs_clarification=clarification,
                withdrawn=withdrawn,
                accuracy_rate=acc_rate,
                field_edit_hotspots=dict(case_field_hotspots[cid].most_common(10)),
            ),
            crf_metrics=crf_metrics,
            edit_count_total=corrected + crf_metrics['edit_count'],
        ))

    # Case-scoped / cohort-wide sanitized audit events
    audit_events = []
    for seq, kind, created_at, event_hash, raw_payload in store.db.execute(
        'SELECT sequence, kind, created_at_utc, event_hash, payload FROM audit_events ORDER BY sequence DESC'
    ):
        payload = json.loads(raw_payload)
        ev_case_id = payload.get('case_id')
        if not ev_case_id and isinstance(payload.get('request'), dict):
            ev_case_id = payload['request'].get('case_id')
        if not ev_case_id and payload.get('job_id'):
            ev_case_id = job_to_case.get(payload['job_id'])
        if not ev_case_id and payload.get('document_id'):
            ev_case_id = doc_to_case.get(payload['document_id'])
        if case_id is not None and ev_case_id != case_id:
            continue
        duration_ms = payload.get('duration_ms')
        if duration_ms is None:
            duration_ms = payload.get('total_duration_ms')
        audit_events.append(dict(
            sequence=seq,
            kind=kind,
            created_at_utc=created_at,
            event_hash=event_hash,
            case_id=ev_case_id,
            job_id=payload.get('job_id'),
            actor_role=_actor_role(payload),
            duration_ms=duration_ms,
            summary=_sanitize_audit_summary(kind, payload),
        ))
        if len(audit_events) >= audit_limit:
            break

    completed_intakes = [i for i in intake_entries if i['status'] == 'completed']
    failed_intakes = [i for i in intake_entries if i['status'] in {'failed', 'needs_attention'}]
    total_reviewed_obs = total_accepted + total_corrected + total_rejected

    return dict(
        schema_version='ai-performance-metrics-0.1',
        generated_at_utc=now(),
        case_id=case_id,
        summary=dict(
            total_cases=len(case_summaries),
            total_intakes=len(intake_entries),
            completed_intakes=len(completed_intakes),
            failed_intakes=len(failed_intakes),
            avg_ocr_duration_ms=_avg([i['ocr_duration_ms'] for i in completed_intakes]),
            avg_deid_duration_ms=_avg([i['deid_duration_ms'] for i in completed_intakes]),
            avg_ai_extraction_duration_ms=_avg([i['ai_extraction_duration_ms'] for i in completed_intakes]),
            avg_total_duration_ms=_avg([i['total_duration_ms'] for i in completed_intakes]),
            total_observations=total_obs,
            total_reviewed_observations=total_reviewed_obs,
            unchanged_ai_observations=total_accepted,
            corrected_ai_observations=total_corrected,
            rejected_ai_observations=total_rejected,
            observation_accuracy_rate=round(total_accepted / total_reviewed_obs, 4) if total_reviewed_obs > 0 else None,
            crf_reviewed_cases=total_crf_reviewed,
            crf_origin_counts=total_crf_origins,
            crf_total_edits=total_crf_edits,
            ocr_agreement=dict(
                match=sum(int((i.get('ocr_agreement') or {}).get('match') or 0) for i in intake_entries),
                mismatch=sum(int((i.get('ocr_agreement') or {}).get('mismatch') or 0) for i in intake_entries),
                unchecked=sum(int((i.get('ocr_agreement') or {}).get('unchecked') or 0) for i in intake_entries),
                disagreements=sum(int((i.get('ocr_agreement') or {}).get('disagreements') or 0) for i in intake_entries),
            ),
            deid_blocked_total=sum(i['deid_blocked_count'] for i in intake_entries),
            no_content_total=sum(i['no_content_count'] for i in intake_entries),
        ),
        intakes=intake_entries,
        cases=case_summaries,
        audit_events=audit_events,
    )
