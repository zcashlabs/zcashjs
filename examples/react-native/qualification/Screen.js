// The #455 P4 qualification screen (./README.md): asks the host which phase to run, runs it,
// and posts the result. Shown instead of the offline checks only in a build made with
// ZCASH_QUALIFICATION_CONTROL set (app.config.js); a normal build never shows it.
import { useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { control, runPhase } from './journey';

export default function QualificationScreen({ zcash, directory, url }) {
  const [lines, setLines] = useState([`Qualification: asking ${url}`]);
  const [result, setResult] = useState(undefined);
  useEffect(() => {
    const host = control(url);
    const add = line => { console.log(`[zcash-qual] ${line}`); setLines(previous => [...previous, line]); };
    let phase = 'unknown';
    Promise.resolve().then(async () => {
      const task = await host.phase();
      phase = task.phase;
      if (phase === 'idle') { setResult('Idle'); return; }
      add(`Phase ${phase}`);
      const value = await runPhase(zcash, directory(), host, task, add);
      await host.report('RESULT', phase, value);
      add(`RESULT ${phase} ${JSON.stringify(value, (_, x) => typeof x === 'bigint' ? x.toString() : x)}`);
      setResult(`Phase ${phase} passed`);
    }).catch(async error => {
      const value = { code: error?.code ?? null, detail: error?.detail ?? null, message: String(error?.message ?? error), stack: error?.stack ?? null };
      add(`ERROR ${phase} ${JSON.stringify(value)}`);
      await host.report('ERROR', phase, value).catch(() => {});
      setResult(`Phase ${phase} FAILED`);
    });
  }, [zcash, directory, url]);
  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 64 }}>
      {lines.map((line, index) => <Text key={index}>{line}</Text>)}
      {result && <Text testID="result">{result}</Text>}
    </ScrollView>
  );
}
