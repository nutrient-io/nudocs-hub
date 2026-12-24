import unittest,json,tempfile,os
from pathlib import Path
from unittest.mock import patch
import fixture
from runner import Failure,record

class FixtureChecks(unittest.TestCase):
    def test_missing_or_placeholder_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            dst=Path(tmp)/'proof'
            good={'complete':True,'origin':'https://nhub-'+'1'*24+'.fly.dev','item':'1'*26,'versions':['2'*26,'3'*26],'thread':'4'*26,'hashes':fixture.HASHES}
            record(dst,good)
            self.assertEqual(fixture.validated(dst),good)
            for change in [{'item':'REPLACE_WITH_ITEM_ID'},{'versions':['3'*26]*2},{'thread':''},{'complete':False},{'hashes':[]},{'origin':good['origin']+'.example.com'}]:
                record(dst,{**good,**change})
                with self.assertRaises(Failure):fixture.validated(dst)
    def test_ambiguous_publish_is_not_repeated(self):
        with tempfile.TemporaryDirectory() as tmp:
            dst=Path(tmp)/'proof'
            src='https://nhub-'+'1'*24+'.vercel.app'
            with patch.object(fixture.sp,'run',side_effect=[fixture.sp.CompletedProcess([],0,src.encode()),fixture.sp.CompletedProcess([],1)]) as command:
                for _ in range(2):
                    with self.assertRaises(Failure):fixture.run('seed',Path(tmp),src,dst)
                self.assertEqual(command.call_count,2)
                with self.assertRaises(Failure):fixture.validated(dst)
    def test_mismatched_restored_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            dst=Path(tmp)/'proof'
            src='https://nhub-'+'1'*24+'.fly.dev'
            record(dst,dict(complete=True,origin=src,item='1'*26,versions=['2'*26,'3'*26],thread='4'*26,hashes=fixture.HASHES))
            for bad in [src,src.replace('.fly.dev','.vercel.app')]:
                with self.assertRaises(Failure):fixture.run('verify',Path(tmp),bad,dst)
