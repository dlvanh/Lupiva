"""Phase 1 tests: stage timing capture, PII-free edit accounting, and GET /api/metrics/ai-performance."""
import hashlib
from http.client import HTTPConnection
import io
import json
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

from PIL import Image, ImageDraw
from ocr_pool.llm import prepare_image
from ocr_pool.llm_workflow import run as run_llm_workflow
from registry_pool.dictionary import digest
from registry_pool.exchange import build_bundle, read
from registry_pool.store import encode
from registry_review import ReviewStore
from registry_review.crf import CRFReview, model_facts
from registry_review.intake import IntakeManager
from registry_review.privacy import PrivacyProposals
from registry_review.server import create_server
from test_patient_intake import image_bytes, synthetic_result
from test_privacy_preview import source_bytes, synthetic_proposal
from test_source_review import DICTIONARY


def _llm_row(**changes):
    item = dict(
        field_id='IMM11', source_label='C3', raw_result='0.65', component='result',
        numeric_value='0.65', comparator='=', unit_raw='g/L', table_kind='general_lab',
        source_column='result', row_box=[30, 100, 890, 185],
    )
    item.update(changes)
    return item


def _llm_record():
    extraction = dict(rows=[_llm_row()], specimens=[], notes=[], warnings=[])
    return dict(
        extraction=extraction, raw_extraction=extraction, normalization_audit=[],
        validation_issues=[], model_requested='synthetic-gemini', model_returned='synthetic-gemini',
        usage=dict(input_tokens=100, output_tokens=50),
    )


class AiPerformanceMetricsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / 'registry.sqlite'
        store = ReviewStore(self.db)
        store.db.execute(
            'INSERT INTO dictionaries VALUES(?,?,?)',
            (DICTIONARY['dictionary_version'], digest(DICTIONARY), encode(DICTIONARY)),
        )
        store.db.commit()
        store.close()

    def tearDown(self):
        self.tmp.cleanup()

    def test_privacy_proposal_records_started_completed_and_duration_ms(self):
        def slow_proposal(path):
            time.sleep(0.02)
            return synthetic_proposal(path)

        manager = PrivacyProposals(self.root, runner=slow_proposal)
        self.addCleanup(manager.close)
        body = source_bytes()
        sha = hashlib.sha256(body).hexdigest()
        job = manager.create(body, sha)
        self.assertIn('created_at_utc', job)
        self.assertIsNone(job['duration_ms'])

        deadline = time.monotonic() + 5
        done = None
        while time.monotonic() < deadline:
            cur = manager.get(job['job_id'])
            if cur['status'] not in {'queued', 'processing'}:
                done = cur
                break
            time.sleep(0.01)
        self.assertIsNotNone(done)
        self.assertEqual(done['status'], 'completed')
        self.assertIsNotNone(done['started_at_utc'])
        self.assertIsNotNone(done['completed_at_utc'])
        self.assertIsInstance(done['duration_ms'], (int, float))
        self.assertGreater(done['duration_ms'], 0.0)
        self.assertNotIn('SENSITIVE LOCAL TEXT', json.dumps(done))

        # Failed proposal also records duration_ms and timestamps
        failing = PrivacyProposals(self.root / 'fail', runner=lambda p: (_ for _ in ()).throw(ValueError('boom')))
        self.addCleanup(failing.close)
        fjob = failing.create(body, sha)
        deadline = time.monotonic() + 5
        fdone = None
        while time.monotonic() < deadline:
            cur = failing.get(fjob['job_id'])
            if cur['status'] not in {'queued', 'processing'}:
                fdone = cur
                break
            time.sleep(0.01)
        self.assertEqual(fdone['status'], 'failed')
        self.assertIsNotNone(fdone['started_at_utc'])
        self.assertIsNotNone(fdone['completed_at_utc'])
        self.assertIsInstance(fdone['duration_ms'], (int, float))

    def test_llm_workflow_records_stage_durations_deid_counts_and_ocr_agreement(self):
        (self.root / 'schemas').mkdir(exist_ok=True)
        (self.root / 'schemas/pool-dictionary.json').write_text(json.dumps(DICTIONARY), encoding='utf-8')

        img1 = self.root / 'doc1.png'
        img1.write_bytes(image_bytes('doc1'))
        sha1 = hashlib.sha256(img1.read_bytes()).hexdigest()

        img2 = self.root / 'doc2.png'
        img2.write_bytes(image_bytes('doc2'))
        sha2 = hashlib.sha256(img2.read_bytes()).hexdigest()

        img3 = self.root / 'doc3.png'
        img3.write_bytes(image_bytes('doc3'))
        sha3 = hashlib.sha256(img3.read_bytes()).hexdigest()

        docs = [
            dict(
                document_id='DOC-1', input_path='doc1.png', input_sha256=sha1,
                privacy=dict(sha256=sha1, crop=[0, 80, 900, 350], masks=[], reviewed=True, automatic=True),
            ),
            dict(
                document_id='DOC-2', input_path='doc2.png', input_sha256=sha2,
                privacy=dict(sha256=sha2, crop=[0, 80, 900, 350], masks=[], reviewed=True, automatic=True),
            ),
            dict(
                document_id='DOC-3', input_path='doc3.png', input_sha256=sha3,
                privacy=dict(sha256=sha3, crop=[0, 80, 900, 350], masks=[], reviewed=True, automatic=True),
            ),
        ]

        def fake_scan(workspace, source, doc, folder):
            time.sleep(0.01)
            return 'not_needed', None

        def fake_outgoing(outgoing_bytes, privacy, scan, models_dir, seen=None):
            time.sleep(0.005)
            # Block DOC-2 via outgoing privacy check; mark DOC-3 as no_content
            if privacy['sha256'] == sha2:
                return 'outgoing_ocr', [dict(text='Dr. SENTINEL_STAFF')]
            return 'outgoing_ocr', []

        def fake_enough(seen):
            # DOC-1 has enough content, DOC-3 has no content
            return (len(fake_enough.calls) == 0, 2 if len(fake_enough.calls) == 0 else 0)
        fake_enough.calls = []

        def tracked_enough(seen):
            res = fake_enough(seen)
            fake_enough.calls.append(1)
            return res

        def fake_extract(body, dictionary, workspace):
            time.sleep(0.01)
            rec = _llm_record()
            rec['ocr_number_agreement'] = ['match', 'mismatch', 'unchecked']
            rec['ocr_number_disagreements'] = [1]
            return rec

        output = self.root / 'llm-out'
        with (
            patch('ocr_pool.llm_workflow.scan_source_dates', side_effect=fake_scan),
            patch('ocr_pool.llm_workflow.check_outgoing', side_effect=fake_outgoing),
            patch('ocr_pool.llm_workflow.enough_result_content', side_effect=tracked_enough),
        ):
            bundle = run_llm_workflow(
                dict(documents=docs), output, self.root,
                extractor=fake_extract, engine='tokenharbor',
            )
        self.assertTrue((bundle / 'dictionary.json').is_file())

        wf = read(output / 'workflow.json')
        self.assertEqual(wf['status'], 'completed')
        self.assertIsInstance(wf['total_duration_ms'], (int, float))
        for stage_name in ('gemini_privacy', 'local_source_dates', 'outgoing_privacy_check', 'gemini_extract', 'gemini_bundle'):
            stage = wf['stages'][stage_name]
            self.assertEqual(stage['status'], 'completed')
            self.assertIn('started_at_utc', stage)
            self.assertIn('completed_at_utc', stage)
            self.assertIsInstance(stage['duration_ms'], (int, float))
            self.assertGreaterEqual(stage['duration_ms'], 0.0)

        health = read(output / 'api-health.json')
        self.assertEqual(health['deid_blocked'], 1)
        self.assertEqual(health['no_content'], 1)
        self.assertEqual(health['sent'], 1)
        self.assertEqual(health['ocr_agreement'], dict(match=1, mismatch=1, unchecked=1, disagreements=1))
        self.assertEqual(len(health['documents']), 3)
        by_doc = {d['document_id']: d for d in health['documents']}
        self.assertTrue(by_doc['DOC-1']['sent'])
        self.assertTrue(by_doc['DOC-2']['deid_blocked'])
        self.assertTrue(by_doc['DOC-3']['no_content'])
        for stage_name in ('gemini_privacy', 'local_source_dates', 'outgoing_privacy_check', 'gemini_extract', 'gemini_bundle'):
            self.assertIn(stage_name, health['stage_durations_ms'])
            self.assertIsInstance(health['stage_durations_ms'][stage_name], (int, float))
        self.assertNotIn('SENTINEL_STAFF', json.dumps(health))

    def test_intake_persists_stage_timings_and_crf_records_duration_and_edit_summary(self):
        app = SimpleNamespace(
            database=self.db,
            bundles={},
            asset_url=lambda key, asset: '/asset',
            exports=SimpleNamespace(configuration=lambda: (DICTIONARY, None, {})),
        )
        privacy = PrivacyProposals(self.root, runner=synthetic_proposal)
        app.privacy = privacy
        self.addCleanup(privacy.close)

        body = image_bytes('intake-timing')
        sha = hashlib.sha256(body).hexdigest()
        pjob = privacy.create(body, sha)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            pcur = privacy.get(pjob['job_id'])
            if pcur['status'] == 'completed':
                break
            time.sleep(0.01)
        plan = dict(pcur['proposal'], reviewed=True, proposal_id=pjob['job_id'])

        def llm_like_runner(job, files, folder):
            bundle = synthetic_result(self.root, job, files, folder)
            out_dir = bundle.parent
            (out_dir / 'workflow.json').write_text(json.dumps(dict(
                status='completed',
                total_duration_ms=250.5,
                stages=dict(
                    gemini_privacy=dict(status='completed', duration_ms=12.0),
                    local_source_dates=dict(status='completed', duration_ms=45.5),
                    outgoing_privacy_check=dict(status='completed', duration_ms=18.25),
                    gemini_extract=dict(status='completed', duration_ms=150.75),
                    gemini_bundle=dict(status='completed', duration_ms=24.0),
                ),
            )), encoding='utf-8')
            (out_dir / 'api-health.json').write_text(json.dumps(dict(
                engine='tokenharbor',
                model='gemini-2.5-pro',
                sent=1, failed=0, not_sent_time_limit=0,
                deid_blocked=0, no_content=0,
                ocr_agreement=dict(match=3, mismatch=0, unchecked=1, disagreements=0),
            )), encoding='utf-8')
            return bundle

        manager = IntakeManager(app, workspace=self.root, root=self.root / 'intakes', runner=llm_like_runner)
        self.addCleanup(manager.close)

        with patch('registry_review.intake.configuration', return_value={}):
            created = manager.create(
                request_id='req-1', file_count=1, same_patient=True,
                actor='SENTINEL_SUBMITTER', role='source_reviewer',
                engine='tokenharbor', privacy=[plan],
            )['job']
            manager.upload(created['job_id'], 'image-0', 'report.png', body)
            manager.start(job_id=created['job_id'])

        deadline = time.monotonic() + 10
        done = None
        while time.monotonic() < deadline:
            j = next(x for x in manager.list()['jobs'] if x['job_id'] == created['job_id'])
            if j['status'] == 'completed':
                done = j
                break
            time.sleep(0.02)
        self.assertIsNotNone(done)
        self.assertEqual(done['ocr_duration_ms'], 45.5)
        expected_deid = round(12.0 + 18.25 + float(pcur['duration_ms']), 2)
        self.assertAlmostEqual(done['deid_duration_ms'], expected_deid, places=2)
        self.assertEqual(done['ai_extraction_duration_ms'], 150.75)
        self.assertEqual(done['total_duration_ms'], 250.5)

        store = ReviewStore(self.db)
        try:
            records = store.intake_records(case_id=created['case_id'])
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]['ocr_duration_ms'], 45.5)
            self.assertEqual(records[0]['ai_extraction_duration_ms'], 150.75)

            # Generate CRF suggestions & approve with mixed origins (source, llm_suggestion, manual_crf, manual_entry)
            app.intakes = manager
            crf = CRFReview(app)
            initial = crf.view(store, created['case_id'])
            from registry_review.workspace import patient_workspace
            ws = patient_workspace(store, DICTIONARY, created['case_id'])
            facts, _ = model_facts(DICTIONARY, ws)
            eligible_fields = [f for f in initial['fields'] if f['eligible']]
            target1, target2 = eligible_fields[0], eligible_fields[1]
            text_field = next(f for f in initial['fields'] if not f['choices'] and not f['options']
                              and f['slot'] not in {target1['slot'], target2['slot']})
            direct = next(f for f in initial['fields'] if f['options'])

            proposals = [
                dict(slot=target1['slot'], value='yes', reason='Synthetic rationale 1', evidence=[facts[0]['id']]),
                dict(slot=target2['slot'], value='yes', reason='Synthetic rationale 2', evidence=[facts[0]['id']]),
            ]
            with (
                patch('registry_review.crf.configuration', return_value={}),
                patch('registry_review.crf.request_suggestions', return_value=(proposals, 'gemini-2.5-pro', {})),
            ):
                crf.generate(store, created['case_id'])
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    draft = crf.view(store, created['case_id'])
                    if draft['job']['status'] != 'running':
                        break
                    time.sleep(0.02)

            sugg_row = store.db.execute(
                "SELECT payload FROM audit_events WHERE kind='crf_suggestions_generated' ORDER BY sequence DESC LIMIT 1"
            ).fetchone()
            sugg_payload = json.loads(sugg_row[0])
            self.assertIsInstance(sugg_payload['duration_ms'], (int, float))
            self.assertIn('started_at_utc', sugg_payload)
            self.assertIn('completed_at_utc', sugg_payload)

            f_t1 = next(f for f in draft['fields'] if f['slot'] == target1['slot'])
            f_t2 = next(f for f in draft['fields'] if f['slot'] == target2['slot'])
            # Accept target1 AI suggestion, override target2 with manual_crf 'no', accept direct source, enter manual text
            manual_no = next(o['id'] for o in f_t2['manual_options'] if o['value'] == 'no')
            receipt = crf.approve(
                store,
                case_id=created['case_id'],
                source_snapshot=draft['source_snapshot'],
                draft_sha256=draft['draft_sha256'],
                selections={
                    direct['slot']: direct['options'][0]['id'],
                    target1['slot']: f_t1['proposal']['id'],
                    target2['slot']: manual_no,
                },
                manual_values={text_field['slot']: 'SENTINEL_MANUAL_TEXT_VALUE'},
                actor='SENTINEL_CLINICIAN',
                role='clinician',
            )
            summary = receipt['edit_summary']
            self.assertEqual(summary['origin_counts']['source'], 1)
            self.assertEqual(summary['origin_counts']['llm_suggestion'], 1)
            self.assertEqual(summary['origin_counts']['manual_crf'], 1)
            self.assertEqual(summary['origin_counts']['manual_entry'], 1)
            self.assertEqual(summary['edited_slots'], 2)
            self.assertEqual(summary['ai_accepted_slots'], 1)
            self.assertEqual(summary['ai_overridden_slots'], 1)
            self.assertEqual(summary['overridden_slot_codes'], [target2['slot']])
            self.assertNotIn('SENTINEL_MANUAL_TEXT_VALUE', json.dumps(summary))

            metrics = store.ai_performance_metrics(case_id=created['case_id'], intakes=manager)
            self.assertEqual(metrics['summary']['crf_reviewed_cases'], 1)
            self.assertEqual(metrics['summary']['crf_total_edits'], 2)
            self.assertEqual(metrics['cases'][0]['crf_metrics']['origin_counts']['llm_suggestion'], 1)
            self.assertEqual(metrics['cases'][0]['crf_metrics']['origin_counts']['manual_crf'], 1)
            self.assertEqual(metrics['cases'][0]['crf_metrics']['origin_counts']['manual_entry'], 1)
            self.assertNotIn('SENTINEL_MANUAL_TEXT_VALUE', json.dumps(metrics))
            self.assertNotIn('SENTINEL_CLINICIAN', json.dumps(metrics))
            self.assertNotIn('SENTINEL_SUBMITTER', json.dumps(metrics))
        finally:
            store.close()

    def test_http_metrics_endpoint_is_read_only_case_scoped_and_zero_pii(self):
        # Build synthetic bundle & start server with IntakeManager
        from test_review_server import synthetic_bundle
        package = synthetic_bundle(self.root)
        server, app = create_server(
            self.root / 'synthetic.sqlite', [self.root / 'bundle'], port=0, synthetic=True,
            intake_workspace=self.root, intake_root=self.root / 'uploads',
            intake_runner=lambda job, files, folder: synthetic_result(self.root, job, files, folder),
        )
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join(timeout=5)))

        def api(path, payload=None, expected=200):
            conn = HTTPConnection('127.0.0.1', server.server_port, timeout=10)
            headers = {'X-Review-Token': app.token, 'Content-Type': 'application/json'} if payload is not None else {}
            conn.request('POST' if payload is not None else 'GET', path,
                         body=json.dumps(payload).encode() if payload is not None else None, headers=headers)
            resp = conn.getresponse()
            status, resp_headers, body = resp.status, dict(resp.getheaders()), resp.read()
            conn.close()
            self.assertEqual(status, expected, body)
            self.assertEqual(resp_headers['Cache-Control'], 'no-store')
            return json.loads(body)

        # Case 1 from synthetic_bundle: accept unchanged
        case1 = api('/api/cases', dict(registry_code='BN-CASE-01', actor='SENTINEL_ACTOR_ONE', role='clinician'))
        assign1 = api('/api/assign', dict(
            document_id=package['documents'][0]['document_id'],
            case_id=case1['case_id'], reason='SENTINEL_REASON_LINK',
            actor='SENTINEL_ACTOR_ONE', role='clinician',
        ))
        api('/api/review', dict(
            package_id='SYNTHETIC-UI', revision=1,
            observation_id=package['observations'][0]['observation_id'],
            action='accept', actor='SENTINEL_ACTOR_ONE', role='clinician',
            reason='SENTINEL_REASON_ACCEPT', expected_assignment_id=assign1['assignment_id'],
        ))

        # Case 2 via intake + observation correction + CRF approval
        job2 = api('/api/intakes', dict(
            request_id='req-case-2', file_count=1, same_patient=True,
            actor='SENTINEL_SUBMITTER_TWO', role='source_reviewer',
        ))['job']
        conn = HTTPConnection('127.0.0.1', server.server_port, timeout=10)
        conn.request(
            'POST', '/api/intakes/image?' + urlencode(dict(job_id=job2['job_id'], file_id='img-0', name='SENTINEL_FILENAME.png')),
            body=image_bytes('case2'),
            headers={'Content-Type': 'application/octet-stream', 'X-Review-Token': app.token},
        )
        self.assertEqual(conn.getresponse().status, 200)
        conn.close()
        api('/api/intakes/start', dict(job_id=job2['job_id']))
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            cur = next(j for j in api('/api/intakes')['jobs'] if j['job_id'] == job2['job_id'])
            if cur['status'] == 'completed':
                break
            time.sleep(0.02)

        pkg2 = api('/api/package?' + urlencode(dict(package_id=cur['package_id'], revision=cur['revision'])))
        obs2 = pkg2['observations'][0]
        doc2_assign = pkg2['documents'][0]['assignment']
        api('/api/review', dict(
            package_id=cur['package_id'], revision=cur['revision'],
            observation_id=obs2['observation_id'], action='correct',
            changes=dict(numeric_value='0.99'),
            actor='SENTINEL_CLINICIAN_TWO', role='clinician',
            reason='SENTINEL_CORRECTION_REASON',
            expected_assignment_id=doc2_assign['assignment_id'],
        ))

        # Check DB audit_events count before GET /api/metrics/ai-performance (must remain read-only)
        before_store = ReviewStore(self.root / 'synthetic.sqlite', read_only=True)
        try:
            before_audit_count = before_store.db.execute('SELECT COUNT(*) FROM audit_events').fetchone()[0]
            before_integrity = before_store.registry.integrity()
        finally:
            before_store.close()

        cohort = api('/api/metrics/ai-performance')
        self.assertEqual(cohort['schema_version'], 'ai-performance-metrics-0.1')
        self.assertIsNone(cohort['case_id'])
        self.assertEqual(cohort['summary']['total_cases'], 2)
        self.assertEqual(cohort['summary']['total_intakes'], 1)
        self.assertEqual(cohort['summary']['completed_intakes'], 1)
        self.assertEqual(cohort['summary']['unchanged_ai_observations'], 1)
        self.assertEqual(cohort['summary']['corrected_ai_observations'], 1)
        self.assertEqual(cohort['summary']['observation_accuracy_rate'], 0.5)
        self.assertTrue(cohort['audit_events'])

        # Scoped query for Case 2
        scoped = api('/api/metrics/ai-performance?' + urlencode(dict(case_id=job2['case_id'])))
        self.assertEqual(scoped['case_id'], job2['case_id'])
        self.assertEqual(scoped['summary']['total_cases'], 1)
        self.assertEqual(scoped['summary']['total_intakes'], 1)
        self.assertEqual(scoped['summary']['unchanged_ai_observations'], 0)
        self.assertEqual(scoped['summary']['corrected_ai_observations'], 1)
        self.assertEqual(scoped['cases'][0]['observation_metrics']['field_edit_hotspots'], {obs2['field_id']: 1})
        self.assertTrue(all(ev['case_id'] == job2['case_id'] for ev in scoped['audit_events']))

        # Unknown case_id -> 404, invalid limit -> 400
        api('/api/metrics/ai-performance?' + urlencode(dict(case_id='case-nonexistent')), expected=404)
        api('/api/metrics/ai-performance?' + urlencode(dict(limit='0')), expected=400)

        # Verify read-only: no audit events added or mutated
        after_store = ReviewStore(self.root / 'synthetic.sqlite', read_only=True)
        try:
            after_audit_count = after_store.db.execute('SELECT COUNT(*) FROM audit_events').fetchone()[0]
            after_integrity = after_store.registry.integrity()
        finally:
            after_store.close()
        self.assertEqual(before_audit_count, after_audit_count)
        self.assertEqual(before_integrity, after_integrity)

        # Zero PII leakage check across both cohort and scoped JSON responses
        serialized = json.dumps([cohort, scoped])
        for sentinel in (
            'SENTINEL_ACTOR_ONE',
            'SENTINEL_REASON_LINK',
            'SENTINEL_REASON_ACCEPT',
            'SENTINEL_SUBMITTER_TWO',
            'SENTINEL_FILENAME',
            'SENTINEL_CLINICIAN_TWO',
            'SENTINEL_CORRECTION_REASON',
            '0.99',
            '0.65',
        ):
            self.assertNotIn(sentinel, serialized)

    def test_superseded_package_revisions_are_not_double_counted(self):
        from ocr_pool import convert_documents
        from test_source_review import CATALOG

        # Build & import revision 1 with 1 observation (C3)
        img = image_bytes('rev-test')
        img_path = self.root / 'rev-source.png'
        img_path.write_bytes(img)
        img_sha = hashlib.sha256(img).hexdigest()

        def build_and_import_revision(revision, value_str, supersedes=None):
            run_dir = self.root / f'run-rev-{revision}'
            (run_dir / 'raw').mkdir(parents=True)
            (run_dir / 'crops').mkdir()
            raw = f'Test\tResult\tUnit\nC3\t{value_str}\tg/L'
            (run_dir / 'raw' / 'T0.txt').write_text(raw, encoding='utf-8')
            Image.open(io.BytesIO(img)).save(run_dir / 'crops' / 'T0.png')
            doc = dict(
                document_id='REV-DOC', input_path='rev-source.png', input_sha256=img_sha,
                tables=[dict(table_id='T0', raw=raw, format='auto')],
            )
            candidate = convert_documents([doc], CATALOG)
            (run_dir / 'candidate-pool.json').write_text(json.dumps(candidate), encoding='utf-8')
            pkg = build_bundle(
                run_dir, self.root / f'bundle-rev-{revision}', DICTIONARY, self.root,
                package_id='PKG-REV', revision=revision, supersedes=supersedes,
            )
            store = ReviewStore(self.db)
            try:
                store.registry.import_package(pkg, DICTIONARY)
            finally:
                store.close()
            return pkg

        pkg1 = build_and_import_revision(1, '0.65')
        store = ReviewStore(self.db)
        try:
            case = store.create_case('BN-REV-01', actor='Tester', role='clinician')
            assign = store.assign_document(
                pkg1['documents'][0]['document_id'], case_id=case['case_id'],
                actor='Tester', role='clinician', reason='Link doc',
            )
            # Review (correct) observation in revision 1
            store.review(
                'PKG-REV', 1, pkg1['observations'][0]['observation_id'],
                action='correct', changes=dict(numeric_value='0.70'),
                expected_assignment_id=assign['assignment_id'],
                actor='Tester', role='clinician', reason='Fix rev 1',
            )

            # Import revision 2 superseding revision 1 (unreviewed yet)
            pkg2 = build_and_import_revision(2, '0.72', supersedes=dict(package_id='PKG-REV', revision=1))
            metrics_before_r2_review = store.ai_performance_metrics(case_id=case['case_id'])
            obs_m1 = metrics_before_r2_review['cases'][0]['observation_metrics']
            self.assertEqual(obs_m1['total'], 1)
            self.assertEqual(obs_m1['corrected'], 0)
            self.assertEqual(obs_m1['pending'], 1)
            self.assertEqual(obs_m1['field_edit_hotspots'], {})
            self.assertIsNone(obs_m1['accuracy_rate'])

            # Accept observation in revision 2 — must NOT double-count revision 1's correction
            store.review(
                'PKG-REV', 2, pkg2['observations'][0]['observation_id'],
                action='accept', expected_assignment_id=assign['assignment_id'],
                actor='Tester', role='clinician', reason='Accept rev 2',
            )
            metrics_after_r2_review = store.ai_performance_metrics(case_id=case['case_id'])
            obs_m2 = metrics_after_r2_review['cases'][0]['observation_metrics']
            self.assertEqual(obs_m2['total'], 1)
            self.assertEqual(obs_m2['accepted_unchanged'], 1)
            self.assertEqual(obs_m2['corrected'], 0)
            self.assertEqual(obs_m2['pending'], 0)
            self.assertEqual(obs_m2['accuracy_rate'], 1.0)
            self.assertEqual(obs_m2['field_edit_hotspots'], {})
            self.assertEqual(metrics_after_r2_review['cases'][0]['edit_count_total'], 0)
        finally:
            store.close()
