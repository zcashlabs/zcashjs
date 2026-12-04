// Coin-holder voting on the voting build of the native core (`npm run setup:voting`):
// the open rounds of a signed voting config, an account's eligibility at a round's snapshot,
// and, with a funded account, a vote and its delayed shares. Nothing here runs with the
// wallet build.
import { useEffect, useRef, useState } from 'react';
import { AppState, Button, Text, TextInput, View } from 'react-native';
import Constants from 'expo-constants';
import { eligibility, trackShares, vote, votingPackage } from './voting';

const settings = Constants.expoConfig?.extra?.voting ?? {};

export default function VotingScreen({ zcash, directory }) {
  const [lines, setLines] = useState([]);
  const [rounds, setRounds] = useState(undefined);
  const [mnemonic, setMnemonic] = useState('');
  const [birthday, setBirthday] = useState('');
  const [eligible, setEligible] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const context = useRef({});
  // Aborted when the app goes to the background (iOS suspends it, and a proof or share pass
  // would be cut off at a random point) or the screen closes: advance() and trackShares()
  // stop at their next checkpoint. Only `background`: Face ID and keychain prompts make the
  // app `inactive` for a moment, which must not stop a vote.
  const foreground = useRef(new AbortController());
  const log = line => {
    console.log(`[zcash-example] voting: ${line}`);
    setLines(previous => [...previous, line]);
  };
  const fail = error => {
    if (error?.code === 'ABORTED') return log('Paused in the background');
    log(`FAILED: ${error?.code ?? ''} ${error?.message ?? error}`);
  };
  // Share passes for a voted round, while the app is in the foreground.
  const shares = roundId => {
    const { session } = context.current;
    trackShares({ session, roundId, signal: foreground.current.signal, log }).catch(fail);
  };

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
      // One request for the vote server's open rounds, each bound to the signed config.
      const open = await session.openRounds({ signal: foreground.current.signal });
      setRounds(open);
      log(open.length ? `Open rounds: ${open.map(({ round }) => round.title).join(', ')}` : 'No open round');
    })().catch(fail);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') foreground.current.abort();
      else if (state === 'active' && foreground.current.signal.aborted) {
        foreground.current = new AbortController();
        // Back in the foreground: shares resume on their own; a vote resumes from where it
        // stopped when Vote is pressed again (advance() picks up the round's durable state).
        const { voted } = context.current;
        if (voted) shares(voted);
      }
    });
    return () => {
      closed = true;
      subscription.remove();
      foreground.current.abort();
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
    // The mnemonic as bytes, cleared once the wallet has imported it and the signer token
    // stands in for it. The typed text is dropped from the input too, though JavaScript
    // has no way to clear a string's own copy.
    const secret = new TextEncoder().encode(mnemonic.trim());
    setMnemonic('');
    try {
      const { result, ...rest } = await eligibility({ zcash, ...context.current, ...first, mnemonic: secret, birthday: Number(birthday) });
      context.current.account = rest;
      setEligible(result.eligible);
      log(result.eligible ? `Eligible: ${result.eligibleWeightZatoshi} zatoshi in ${result.distinctNotes} notes` : 'Not eligible at the snapshot');
    } finally { secret.fill(0); }
  });
  const castVote = run(async () => {
    const kind = await vote({ ...context.current, ...context.current.account, ...first, signal: foreground.current.signal, log });
    log(`Voted: ${kind}`);
    if (kind === 'background_share_work_only') {
      context.current.voted = first.roundId;
      shares(first.roundId);
    }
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
