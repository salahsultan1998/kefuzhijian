import unittest

from workbench.grading import GradeInputs, build_grades, validate_limits


class GradingTests(unittest.TestCase):
    def setUp(self):
        self.limits = {
            '反馈速度': 10, '反馈质量': 30, '内容审核': 15, '封禁处理': 15,
            '竞品完成度': 5, '竞品质量': 10, '游戏体验': 10, '建议': 5, '临时任务': 5,
        }
        self.period = {'agents': [['a', '测试客服']]}
        self.data = {
            'stats': {'a': {'valid': 100, 'late': 0, 'mean': 35}},
            'queues': {name: [{'owner': 'a'}] for name in ('反馈质量', '内容审核', '封禁处理')},
        }
        self.inputs = GradeInputs(manual={
            ('a', '竞品完成度'): 5, ('a', '竞品质量'): 10, ('a', '游戏体验'): 10,
            ('a', '建议'): 5, ('a', '临时任务'): 5,
        })
        for name, status in [('反馈质量', '合格'), ('内容审核', '正常'), ('封禁处理', '正常')]:
            self.inputs.reviews[name] = {0: {'status': status}}

    def grades(self):
        return build_grades(self.period, self.data, self.inputs, self.limits)

    def test_missing_speed_empty_sample_and_unknown_need_reasons_even_for_zero(self):
        self.data['stats'] = {}
        self.data['queues']['反馈质量'] = []
        self.inputs.reviews['内容审核'] = {0: {'status': '无法判断'}}
        self.assertFalse(self.grades()['complete'])
        self.inputs.overrides = {
            ('a', '反馈速度'): {'score': 0, 'reason': '  '},
            ('a', '反馈质量'): {'score': 28, 'reason': '人工复核'},
            ('a', '内容审核'): {'score': 12, 'reason': '复查源记录'},
        }
        self.assertFalse(self.grades()['complete'])
        self.inputs.overrides[('a', '反馈速度')]['reason'] = '主管复查'
        grades = self.grades()
        self.assertTrue(grades['complete'])
        self.assertEqual(grades['rows'][0]['total'], 90)
        self.assertEqual(grades['rows'][0]['cells'][0]['reason'], '主管复查')

    def test_override_cannot_bypass_pending_reviews_or_replace_computed_grade(self):
        self.data['queues']['内容审核'].append({'owner': 'a'})
        self.inputs.overrides = {('a', '内容审核'): {'score': 12, 'reason': '旧补录'}}
        self.assertFalse(self.grades()['complete'])
        self.inputs.reviews['内容审核'] = {0: {'status': '正常'}, 1: {'status': '无法判断'}}
        self.assertEqual(self.grades()['rows'][0]['total'], 105)
        self.inputs.reviews['内容审核'] = {0: {'status': '正常'}, 1: {'status': '错误'}}
        self.assertEqual(self.grades()['rows'][0]['total'], 97.5)

    def test_drafts_hide_old_decisions_and_cannot_be_overridden(self):
        for index, (name, good) in enumerate([('反馈质量', '合格'), ('内容审核', '正常'),
                                              ('封禁处理', '正常')], start=1):
            with self.subTest(module=name):
                original = self.inputs.reviews[name]
                self.inputs.overrides = {('a', name): {'score': 1, 'reason': '上次补录'}}
                for item in [
                    {'draft': {'status': good}},
                    {'status': good, 'draft': {'status': '无法判断'}},
                    {'status': '无法判断', 'draft': {'status': good}},
                    {'comment': '旧备注'},
                ]:
                    self.inputs.reviews[name] = {0: item}
                    result = self.grades()
                    self.assertFalse(result['complete'])
                    self.assertEqual(result['rows'][0]['cells'][index], {'score': None, 'note': '0/1 已查'})
                self.inputs.reviews[name] = {0: {'status': '无法判断'}}
                self.assertEqual(self.grades()['rows'][0]['cells'][index]['score'], 1)
                self.inputs.reviews[name] = original

    def test_pending_draft_is_excluded_from_partial_rate(self):
        self.data['queues']['反馈质量'].append({'owner': 'a'})
        self.inputs.reviews['反馈质量'] = {
            0: {'status': '合格'},
            1: {'status': '不合格', 'draft': {'status': '合格'}},
        }
        row = self.grades()['rows'][0]
        self.assertEqual(row['cells'][1], {'score': 30, 'note': '1/2 已查'})
        self.assertIsNone(row['total'])

    def test_speed_uses_mean_and_configured_continuous_deduction(self):
        rule = {'满分': 10, '满分时长': 40, '扣分间隔': 10, '每次扣分': 1, '最低分': 0}
        self.assertEqual(validate_limits(self.limits)['反馈速度'], rule)
        self.limits['反馈速度'] = rule
        stats = self.data['stats']['a']
        stats['late'] = 23
        for mean, expected in [(0, 10), (29.5, 10), (40, 10), (40.1, 9.99), (45, 9.5),
                               (50, 9), (140, 0), (360, 0)]:
            stats['mean'] = mean
            self.assertEqual(self.grades()['rows'][0]['cells'][0]['score'], expected)
        rule.update(满分=12, 满分时长=30, 扣分间隔=8, 每次扣分=2, 最低分=3)
        self.assertEqual(self.grades()['maximum'], 107)
        self.assertEqual(self.grades()['rows'][0]['cells'][0]['score'], 3)
        stats['mean'] = 30.1
        self.assertEqual(self.grades()['rows'][0]['cells'][0]['score'], 11.98)
        stats.update(mean=None, late=100)
        self.assertTrue(self.grades()['rows'][0]['cells'][0]['eligible'])
        for key, value in [('扣分间隔', 0), ('最低分', 13), ('每次扣分', -1), ('满分时长', None)]:
            with self.assertRaises(ValueError):
                validate_limits({**self.limits, '反馈速度': {**rule, key: value}})

    def test_manual_over_limit_prevents_finalization_and_config_changes_only_draft(self):
        self.data['stats']['a'] = {'valid': 1462, 'late': 23, 'mean': 41.6}
        final = self.grades()
        self.limits['反馈速度'] = 15
        self.assertEqual(final['rows'][0]['total'], 104.84)
        self.assertEqual(self.grades()['rows'][0]['total'], 109.84)
        for invalid in (None, '', 'NaN', -1, 5.5):
            self.inputs.manual['a', '建议'] = invalid
            self.assertFalse(self.grades()['complete'])


if __name__ == '__main__':
    unittest.main()
