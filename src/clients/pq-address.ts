/**
 * Shape check for the single-receiver Revision 2 Bonsai (ZIP 333) addresses the wallet's
 * own native discovery asks the light server about (#453). The pinned transparent-address
 * codec predates Revision 2 and refuses them; this admits only a lowercase Bech32m string
 * with the transparent-including Revision 2 Unified Address HRP of the wallet's network and
 * a valid checksum. It is not used for caller-supplied addresses.
 */
import { invalidArgument } from '../errors.js';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M = 0x2bc830a3;
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const hrps = { main: 'tu', test: 'tutest', regtest: 'turegtest' } as const;

function polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i]!;
  }
  return chk >>> 0;
}

export function validatePqAddress(address: unknown, family: keyof typeof hrps): string {
  const hrp = hrps[family];
  // A Bonsai single-receiver UA is far below this; the bound only caps the work.
  if (typeof address !== 'string' || address.length > 512 || !address.startsWith(hrp + '1')) throw invalidArgument();
  const data = address.slice(hrp.length + 1);
  if (data.length < 6) throw invalidArgument();
  const values: number[] = [];
  for (const c of data) {
    const v = CHARSET.indexOf(c);
    if (v < 0) throw invalidArgument();
    values.push(v);
  }
  const expanded = [...hrp].map(c => c.charCodeAt(0) >> 5).concat(0, [...hrp].map(c => c.charCodeAt(0) & 31));
  if (polymod([...expanded, ...values]) !== BECH32M) throw invalidArgument();
  return address;
}
