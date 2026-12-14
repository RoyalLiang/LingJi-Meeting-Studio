#!/usr/bin/env python3
"""Private batch shadow inference. Never commits business transcript or actions."""
import argparse
import hashlib
import json
import os
import pathlib
import time

from intent_inputs import digest
def case_batches(path, size=1000):
    with path.open(encoding="utf-8") as source:
        batch = []
        for line in source:
            if line.strip():
                batch.append(json.loads(line))
            if len(batch) == size:
                yield batch
                batch = []
        if batch:
            yield batch


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cases', type=pathlib.Path, required=True)
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--model-dir', default=str(pathlib.Path(__file__).parent/'model'))
    parser.add_argument('--adapter', type=pathlib.Path)
    args = parser.parse_args()
    os.umask(0o077)
    predict_cases(args)


def predict_cases(args, engine=None):
    """Pass the verified engine only after independent reload checks pass."""
    if args.output.exists():
        raise ValueError('Prediction output already exists; use a new round artifact')
    if not args.cases.stat().st_size:
        raise ValueError('Empty prediction round')
    if engine is None:
        from quantized_runtime import QuantizedDecisionEngine
        engine = QuantizedDecisionEngine(args.model_dir, lora_adapter=args.adapter)
    count = calls = failures = 0
    started = time.monotonic()
    args.output.parent.mkdir(parents=True,exist_ok=True)
    with args.output.open("x", encoding="utf-8") as output:
        for cases in case_batches(args.cases):
            cache = {}
            for case in cases:
                row = {key:case[key] for key in ('sample_id','input_hash','family','task')}
                if case.get('rejected'):
                    row.update(error=case['rejected'], choice=None, probabilities={})
                else:
                    try:
                        key = digest(case['request'])
                        if key not in cache:
                            calls += 1
                            cache[key] = engine.predict(case['request'])
                        result = cache[key]
                        answer = result['answers'][case['task']]
                        if answer['choice'] not in case['request']['questions'][case['task']]['criteria']:
                            raise ValueError('Invalid native choice')
                        row.update(choice=answer['choice'], probabilities=answer['probabilities'], input_tokens=result.get('input_tokens'))
                    except Exception as error:
                        failures += 1
                        row.update(error=type(error).__name__, choice=None, probabilities={})
                output.write(json.dumps(row,ensure_ascii=False)+'\n')
                count += 1
            print(json.dumps({'shadow_predictions':count,'model_calls':calls,'failures':failures}),flush=True)
    if not count:
        raise ValueError('Empty prediction round')
    checksum=hashlib.sha256()
    with args.cases.open('rb') as raw:
        for block in iter(lambda:raw.read(1024*1024), b''):
            checksum.update(block)
    report = {'cases':count,'predictions':count,'model_calls':calls,'failures':failures,
              'seconds':round(time.monotonic()-started,3),'runtime':engine.runtime_info(),
              'cases_sha256':checksum.hexdigest(),
              'adapter_sha256':hashlib.sha256((args.adapter/'adapter_model.safetensors').read_bytes()).hexdigest() if args.adapter else None,
              'shadow_only':True,'business_writes':0,'quality_benchmark':False}
    args.output.with_suffix('.report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps({key:report[key] for key in ('cases','predictions','model_calls','failures','seconds')}),flush=True)
    if failures:
        raise RuntimeError('Shadow predictions contain failures; artifacts retained for annotation')


if __name__=='__main__':main()
