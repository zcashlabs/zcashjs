// Coin-holder voting on the voting build of the native core (`npm run setup:voting`):
// the open rounds of a signed voting config, an account's eligibility at a round's snapshot,
// and, with a funded account, a vote. Nothing here runs with the wallet build.
import { useEffect, useRef, useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import Constants from 'expo-constants';
import { eligibility, openRounds, vote, votingPackage } from './voting';

const settings = Constants.expoConfig?.extra?.voting ?? {};

export default function VotingScreen({ zcash, directory }) {
  const [lines, setLines] = useState([]);
  const [rounds, setRounds] = useState(undefined);
  const [mnemonic, setMnemonic] = useState('');
  const [birthday, setBirthday] = useState('');
  const [eligible, setEligible] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const context = useRef({});
  const log = line => {
    console.log(`[zcash-example] voting: ${line}`);
    setLines(previous => [...previous, line]);
  };
  const fail = error => log(`FAILED: ${error?.code ?? ''} ${error?.message ?? error}`);

  useEffect(() => {
    let closed = false;
    (async () => {
      const { createVoting } = votingPackage();
      // A real app keeps this wallet encrypted, with its key in secure storage.
      const wallet = await zcash.createWalletClient(settings.lightwalletd, {
        network: 'testnet', storage: { kind: 'native-filesystem', path: `${directory}/zcash-example-voting` },
        // Voting proves in its own engine; a send would need these files (downloadProvingParameters).
        proving: zcash.nativeProving({ directory: `${directory}/zcash-params` }),
      });
      let light, session;
      try {
        light = await zcash.createLightClient(settings.lightwalletd, { network: 'testnet' });
        // voting.db goes in the wallet's directory.
        session = await createVoting(wallet, { config: settings.config, network: 'testnet', walletId: 'example' });
      } catch (error) {
        // Offline at start, say: close the wallet, or opening it again fails with STORAGE_BUSY.
        await wallet.close().catch(() => {});
        throw error;
      }
      context.current = { wallet, light, session };
      // Left before it opened: the cleanup below found nothing to close.
      if (closed) return session.close().finally(() => wallet.close()).catch(() => {});
      log(`Signed config: ${session.rounds().length} rounds, ${session.skippedRounds().length} skipped`);
      const open = await openRounds(session);
      setRounds(open);
      log(open.length ? `Open rounds: ${open.map(({ round }) => round.title).join(', ')}` : 'No open round');
    })().catch(fail);
    return () => {
      closed = true;
      const { wallet, session } = context.current;
      session?.close().finally(() => wallet?.close()).catch(() => {});
    };
  }, []);

  const run = action => async () => {
    setBusy(true);
    try { await action(); } catch (error) { fail(error); } finally { setBusy(false); }
  };
  const [first] = rounds ?? [];
  const checkEligibility = run(async () => {
    const { result, ...rest } = await eligibility({ zcash, ...context.current, ...first, mnemonic, birthday: Number(birthday) });
    context.current.account = rest;
    setEligible(result.eligible);
    log(result.eligible ? `Eligible: ${result.eligibleWeightZatoshi} zatoshi in ${result.distinctNotes} notes` : 'Not eligible at the snapshot');
  });
  const castVote = run(async () => {
    log(`Voted: ${await vote({ ...context.current, ...context.current.account, ...first, mnemonic, log })}`);
  });

  return (
    <View testID="voting" style={{ marginTop: 24 }}>
      <Text style={{ fontWeight: 'bold' }}>Voting</Text>
      {lines.map((line, index) => <Text key={index}>{line}</Text>)}
      {first && <>
        <TextInput placeholder="Testnet mnemonic" secureTextEntry autoCapitalize="none" value={mnemonic} onChangeText={setMnemonic} />
        <TextInput placeholder="Birthday height" keyboardType="number-pad" value={birthday} onChangeText={setBirthday} />
        <Button title={`Check eligibility in ${first.round.title}`} disabled={busy || !mnemonic || !birthday} onPress={checkEligibility} />
        {eligible && <Button title="Vote (first proposal)" disabled={busy} onPress={castVote} />}
      </>}
    </View>
  );
}
