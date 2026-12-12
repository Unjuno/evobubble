import unittest
from local_model_smoke import parse_answer

class LocalModelSmokeTests(unittest.TestCase):
    def test_strict_integer_only(self):
        for text,value in [('0',0),(' -20\n',-20),('+7',7)]:
            self.assertEqual(parse_answer(text),(value,'integer'))
        for text in ('2+2','Answer: 4','4.0','4\n5','１２','9'*33,'1000000001',None):
            self.assertEqual(parse_answer(text),(None,'invalid_format'))
        self.assertEqual(parse_answer('ABSTAIN'),(None,'declared_abstain'))
