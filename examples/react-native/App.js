// Offline checks for @zcashlabs/zcash.js on React Native: the same API as Node and
// browsers, with the Zakura core running natively (no WebAssembly).
import { useEffect, useState } from 'react';
import { AppState, ScrollView, Text } from 'react-native';
// The wallet database and proving parameters go in a directory the OS keeps out of
// iCloud, device and Android Auto Backup (Library/Application Support/zcash.js, excluded
// from backup, on iOS; noBackupFilesDir/zcash.js on Android), not in Documents. An app
// imports it from its native package; ./native finds whichever the example has.
import { noBackupDirectory } from './native';
import * as zcash from '@zcashlabs/zcash.js';
import { checks } from './checks';
import { votingPackage } from './voting';
import VotingScreen from './VotingScreen';
import Constants from 'expo-constants';
import QualificationScreen from './qualification/Screen';

// Only a build made with ZCASH_QUALIFICATION_CONTROL (app.config.js, #455 P4) has this.
const qualification = Constants.expoConfig?.extra?.qualification;

export default function App() {
  if (qualification) return <QualificationScreen zcash={zcash} directory={noBackupDirectory} url={qualification.control} />;
  return <Checks />;
}

function Checks() {
  const [lines, setLines] = useState(['Running…']);
  const [result, setResult] = useState(undefined);
  useEffect(() => {
    const add = line => {
      console.log(`[zcash-example] ${line}`);
      setLines(previous => [...previous, line]);
    };
    // In the chain, so that a failure to prepare the directory is reported like the others.
    Promise.resolve().then(() => checks(zcash, noBackupDirectory(), add,
      // React Native pauses timers while the app is not in the foreground (a locked device).
      { timers: AppState.currentState === 'active' }))
      .then(() => setResult('All checks passed'))
      .catch(error => {
        const text = `FAILED: ${error?.code ?? ''} ${error?.message ?? error}`;
        console.log(`[zcash-example] ${text}\n${error?.stack ?? ''}`);
        setResult(text);
      });
  }, []);
  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 64 }}>
      {lines.map((line, index) => <Text key={index}>{line}</Text>)}
      {result && <Text testID="result">{result}</Text>}
      {/* With the voting build of the native core (npm run setup:voting). */}
      {result && votingPackage() && <VotingScreen zcash={zcash} directory={noBackupDirectory()} />}
    </ScrollView>
  );
}
