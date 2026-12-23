"""Individual report data, archive isolation, translation and media boundaries."""
import json
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image

from workbench.agent_reports import agent_archive, individual_reports, thumbnail, translations
from workbench.grading import build_grades, COLUMNS
from workbench.period_records import PeriodSnapshot


class AgentReports(unittest.TestCase):
    def setUp(self):
        self.period = dict(id='qa', start='2026-11-01', end='2026-11-30', status='进行中',
                           agents=[['a', 'Ali'], ['a-2', 'Sara']])
        self.limits = dict.fromkeys(COLUMNS, 10)
        self.snapshot = PeriodSnapshot('qa', {
            'stats': {'a': {'valid': 12, 'late': 1, 'mean': 41}},
            'queues': {
                '反馈质量': [
                    {'owner': 'a', 'id': 'err1', 'text': 'عندي مشكلة', 'result': 'أرسل رقم الطلب'},
                    {'owner': 'a-2', 'id': 'good2', 'text': 'اللاعب', 'result': 'شكرا'},
                    {'owner': 'a', 'id': 'draft', 'text': 'unconfirmed'},
                    {'owner': 'a', 'id': 'pending', 'text': 'pending'},
                ],
                '内容审核': [{'owner': 'a', 'id': 'err2', 'text': 'abc', 'result': '删除'}],
                '封禁处理': [{'owner': 'a-2', 'id': 'old', 'result': '无操作', 'end': '2026-11-12'}],
            },
        }, {
            'decisions:qa:反馈质量': json.dumps({
                '0': {'status': '不合格', 'comment': 'Error memo'},
                '1': {'status': '合格', 'comment': 'Correct memo'},
                '2': {'status': '不合格', 'draft': {'status': '合格'}},
            }),
            'decisions:qa:内容审核': json.dumps({'0': {'status': '错误'}}),
            'decisions:qa:封禁处理': json.dumps({'0': {'status': '无法判断'}}),
            'scores-qa竞品报告': json.dumps({'a-note': 'ملاحظة', 'a-2-note': '乙的备注', 'note': 'legacy shared'}),
        })
        self.grades = build_grades(self.period, self.snapshot.source, self.snapshot.grade_inputs(), self.limits)

    def test_scopes_use_confirmed_records_only_and_never_cross_agent_boundaries(self):
        one, two = individual_reports(self.snapshot, self.grades, 'all', translations())
        self.assertEqual([r['number'] for r in one['错误明细']], ['err1', 'err2'])
        self.assertEqual(one['错误明细'][0]['result'], 'أرسل رقم الطلب')
        self.assertEqual(one['错误明细'][0]['comment'], 'Error memo')
        self.assertEqual(one['错误明细'][1]['result'], translations()('删除'))
        self.assertEqual(one['checked'], 2)
        self.assertEqual(two['正确明细'][0]['number'], 'good2')
        self.assertEqual(two['历史未计分'][0]['end'], '2026-11-12')
        self.assertEqual(one['notes'], [('竞品报告', 'ملاحظة')])
        self.assertEqual(two['notes'], [('竞品报告', '乙的备注')])
        self.assertNotIn('Correct memo', str(one))
        self.assertNotIn('Error memo', str(two))
        self.assertNotIn('legacy shared', str([one, two]))
        only, empty = individual_reports(self.snapshot, self.grades, 'errors', translations())
        self.assertEqual(only, one)
        self.assertEqual(empty['checked'], 2)
        self.assertFalse(empty['正确明细'] or empty['历史未计分'] or empty['错误明细'])
        self.assertEqual(empty['notes'], two['notes'])

    def test_archive_handles_filename_collisions_and_includes_people_without_errors(self):
        self.grades['rows'][0]['name'] = '../Sam'
        self.grades['rows'][1]['name'] = '_sam'
        with patch('workbench.agent_reports.agent_pdf', side_effect=[b'first', b'second']):
            archive = agent_archive(self.period, self.snapshot, self.grades, self.limits, 'errors')
        with ZipFile(archive) as files:
            self.assertEqual(files.namelist(), ['_Sam_2026-11.pdf', '_sam_2_2026-11.pdf'])
            self.assertEqual(files.read('_sam_2_2026-11.pdf'), b'second')

    def test_pdf_paginates_long_lines_and_keeps_attachments_linked(self):
        record = self.snapshot.source['queues']['内容审核'][0]
        record['text'] = 'https://image.example/preview.jpeg'
        self.snapshot.source['queues']['反馈质量'][0]['text'] = 'مرحبا بالعالم ' * 450
        image = BytesIO()
        Image.new('RGB', (80, 80), 'white').save(image, 'JPEG')
        with patch('workbench.agent_reports.thumbnail', return_value=image.getvalue()):
            archive = agent_archive(self.period, self.snapshot, self.grades, self.limits, 'errors')
        with ZipFile(archive) as files:
            first = files.read('Ali_2026-11.pdf')
            second = files.read('Sara_2026-11.pdf')
            self.assertTrue(first.startswith(b'%PDF-'))
            self.assertIn(b'/Subtype /Image', first)
            self.assertIn(b'https://image.example/preview.jpeg', first)
            self.assertNotIn(b'https://image.example/preview.jpeg', second)
            self.assertGreater(first.count(b'/Type /Page\n'), 2)

    def test_missing_action_and_blank_translation_are_actionable(self):
        self.snapshot.source['queues']['内容审核'][0]['result'] = '新操作'
        with self.assertRaisesRegex(ValueError, '新操作'):
            individual_reports(self.snapshot, self.grades, 'errors', translations())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ar.json'
            path.write_text('{"总成绩": ""}', encoding='utf-8')
            with patch('workbench.agent_reports.TRANSLATIONS', path):
                with self.assertRaisesRegex(ValueError, '总成绩'):
                    translations()('总成绩')
                path.write_text('{"总成绩": "المجموع"}', encoding='utf-8')
                self.assertEqual(translations()('总成绩'), 'المجموع')

    def test_only_approved_images_are_fetched_and_redirects_are_not_followed(self):
        hosts = ['image.example']
        with patch('workbench.agent_reports.HTTPSConnection') as connect:
            for url in ['http://image.example/a.jpg', 'https://other.example/a.jpg',
                        'https://image.example/video.mp3', 'https://image.example@other.example/a.png']:
                self.assertIsNone(thumbnail(url, hosts))
            connect.assert_not_called()
            response = connect.return_value.getresponse.return_value
            response.status = 302
            self.assertIsNone(thumbnail('https://image.example/a.jpg', hosts))
            self.assertEqual(connect.call_count, 1)
            response.status = 200
            response.read.return_value = b'invalid'
            self.assertIsNone(thumbnail('https://image.example/a.jpg', hosts))
            data = BytesIO()
            Image.new('RGB', (750, 520), 'white').save(data, 'PNG')
            response.read.return_value = data.getvalue()
            image = thumbnail('https://image.example/a.png', hosts)
            self.assertEqual(Image.open(BytesIO(image)).width, 420)
