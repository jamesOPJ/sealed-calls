import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, parseEther, type Hex } from 'viem';

const BNB = (n: number) => parseEther(String(n));
// Feed prices have 18 decimals (BNB per token); tests use round numbers, only ratios matter.
const PRICE = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const HOUR = 3600n;
const MIN_BOND = BNB(0.002);
const POST_FEE = BNB(0.0005);
const BURN = getAddress('0x000000000000000000000000000000000000dEaD');
const TOKEN = getAddress('0x00000000000000000000000000000000004c4444'); // a mainnet Four.meme token address
const OTHER = getAddress('0x0000000000000000000000000000000000007777'); // a token the relay never prices
const ZERO = getAddress('0x0000000000000000000000000000000000000000');
const Status = { Open: 0, Settling: 1, Right: 2, Wrong: 3, Void: 4 } as const;

void describe('SealedCalls', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [relayer, caller, buyerA, buyerB, outsider, treasury] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const balance = (address: Hex) => publicClient.getBalance({ address });

  const handleOf = (v: unknown): Hex =>
    (typeof v === 'string'
      ? v
      : ((v as { bytes32Hex?: string }).bytes32Hex ?? (v as { handle?: string }).handle)) as Hex;

  async function setup() {
    const book = await viem.deployContract('PriceBook', [relayer.account.address]);
    const market = await viem.deployContract('SealedCalls', [
      treasury.account.address,
      MIN_BOND,
      POST_FEE,
      book.address,
    ]);
    await book.write.push([[TOKEN], [PRICE(600)], 1n]); // a price from before any call
    return { book, market };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;
  type PostedCall = { id: bigint; postedAt: bigint; expiry: bigint };

  async function encryptCall(market: Hex, from: Hex, up: boolean, moveBps: number) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'bool', value: up },
        { type: 'uint16', value: moveBps },
      ],
      contractAddress: market,
      userAddress: from,
    });
    return { up: handleOf(encryptedValues[0]), move: handleOf(encryptedValues[1]), inputProof: inputProof as Hex };
  }

  const bondFor = (price: bigint) => (price > MIN_BOND ? price : MIN_BOND);
  const payFor = (price: bigint) => bondFor(price) + POST_FEE; // what a caller sends with a call

  async function post(ctx: Ctx, up: boolean, moveBps: number, price = BNB(0.01), hours = 2n): Promise<PostedCall> {
    const now = BigInt(await networkHelpers.time.latest());
    const expiry = now + hours * HOUR + 10n;
    const enc = await encryptCall(ctx.market.address, caller.account.address, up, moveBps);
    await ctx.market.write.post([TOKEN, expiry, price, enc.up, enc.move, enc.inputProof], {
      account: caller.account,
      value: payFor(price),
    });
    const id = (await ctx.market.read.callCount()) - 1n;
    const c = await ctx.market.read.getCall([id]);
    return { id, postedAt: c.postedAt, expiry };
  }

  // The relayer pushes a round at (about) time `at`; returns its round id.
  async function pushAt(ctx: Ctx, answer: number, at: bigint): Promise<bigint> {
    const now = BigInt(await networkHelpers.time.latest());
    if (at > now) await networkHelpers.time.increaseTo(at);
    await ctx.book.write.push([[TOKEN], [PRICE(answer)], 1n]);
    return ctx.book.read.latestRound([TOKEN]);
  }

  // Start round 5 minutes after posting, end round 5 minutes after expiry, then settle.
  async function settleWith(ctx: Ctx, call: PostedCall, entry: number, exit: number) {
    const entryRound = await pushAt(ctx, entry, call.postedAt + 300n);
    const exitRound = await pushAt(ctx, exit, call.expiry + 300n);
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
  }

  // Public decryption of the result and of the call itself (right, up, moveBps), as the keeper does it.
  async function publicDecrypt(handles: Hex[]) {
    const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: handles });
    return { values: res.clearValues.map((v: { value: unknown }) => v.value), args: res.checkSignaturesArgs };
  }

  async function finalize(ctx: Ctx, id: bigint) {
    const c = await ctx.market.read.getCall([id]);
    const { values, args } = await publicDecrypt([c.right, c.up, c.moveBps]);
    await ctx.market.write.finalize([id, args.abiEncodedCleartexts as Hex, args.decryptionProof as Hex]);
    return Boolean(values[0]);
  }

  // User decryption permits start at the wall clock; keep the chain clock ahead of it so a slow run cannot make the
  // permit look like it starts in the future.
  async function chainAhead() {
    await networkHelpers.time.increase(60);
  }

  // ---------------------------------------------------------------- price feeds

  void it('only the relayer pushes prices; rounds keep their mainnet block and cannot be read past the end', async function () {
    const ctx = await setup();
    await assert.rejects(ctx.book.write.push([[TOKEN], [PRICE(1)], 1n], { account: outsider.account }));
    await assert.rejects(ctx.book.write.push([[TOKEN], [0n], 1n])); // no zero or negative prices
    await assert.rejects(ctx.book.write.push([[TOKEN, OTHER], [PRICE(1)], 1n])); // one price per token
    await assert.rejects(ctx.book.write.push([[TOKEN], [PRICE(1), PRICE(2)], 1n])); // and no extra prices dropped silently
    const [id, answer] = await ctx.book.read.latestRoundData([TOKEN]);
    assert.equal(id, 1n);
    assert.equal(answer, PRICE(600));
    await ctx.book.write.push([[TOKEN, OTHER], [PRICE(601), PRICE(5)], 48_000_000n]); // several tokens, one mainnet block
    assert.equal(await ctx.book.read.sourceBlockOf([TOKEN, 2n]), 48_000_000n);
    assert.equal((await ctx.book.read.getRoundData([OTHER, 1n]))[1], PRICE(5));
    await assert.rejects(ctx.book.read.getRoundData([TOKEN, 3n]));
    await assert.rejects(ctx.book.read.getRoundData([TOKEN, 0n]));
    assert.deepEqual(await ctx.book.read.latestRoundData([BURN]), [0n, 0n, 0n, 0n, 0n]); // never priced
  });

  void it('any token can be called; one the relay never prices is voided and refunded', async function () {
    const ctx = await setup();
    const now = BigInt(await networkHelpers.time.latest());
    const expiry = now + 2n * HOUR;
    const enc = await encryptCall(ctx.market.address, caller.account.address, true, 300);
    await ctx.market.write.post([OTHER, expiry, BNB(0.01), enc.up, enc.move, enc.inputProof], {
      account: caller.account,
      value: payFor(BNB(0.01)),
    });
    await ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.01) });
    await networkHelpers.time.increaseTo(expiry + 2n * HOUR + 1n);
    const callerBefore = await balance(caller.account.address);
    await ctx.market.write.voidWithoutPrice([0n]);
    assert.equal((await ctx.market.read.getCall([0n])).status, Status.Void);
    assert.equal(await balance(caller.account.address), callerBefore + BNB(0.01) + POST_FEE); // bond and fee back
    await ctx.market.write.refund([0n, buyerA.account.address]);
    assert.equal(await balance(ctx.market.address), 0n);
    const enc2 = await encryptCall(ctx.market.address, caller.account.address, true, 300);
    const later = BigInt(await networkHelpers.time.latest()) + 2n * HOUR;
    await assert.rejects(
      ctx.market.write.post([ZERO, later, BNB(0.01), enc2.up, enc2.move, enc2.inputProof], {
        account: caller.account,
        value: payFor(BNB(0.01)),
      }),
    );
  });

  // ---------------------------------------------------------------- access

  void it('lets the caller and a paying buyer decrypt the call, and nobody else', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 250);
    const c = await ctx.market.read.getCall([call.id]);
    const as = (user: Hex) => ({ contractAddress: ctx.market.address, userAddress: user });
    await chainAhead();

    assert.equal(await fhevm.helpers.decryptBool({ ebool: c.up, ...as(caller.account.address) }), true);
    assert.equal(await fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(caller.account.address) }), 250);
    await assert.rejects(fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(outsider.account.address) }));

    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    await chainAhead();
    assert.equal(await fhevm.helpers.decryptBool({ ebool: c.up, ...as(buyerA.account.address) }), true);
    assert.equal(await fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(buyerA.account.address) }), 250);
    await assert.rejects(fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(outsider.account.address) }));
  });

  void it('raises a target below the minimum move to 1% under encryption', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 5);
    const c = await ctx.market.read.getCall([call.id]);
    await chainAhead();
    assert.equal(
      await fhevm.helpers.decryptUint16({
        euint16: c.moveBps,
        contractAddress: ctx.market.address,
        userAddress: caller.account.address,
      }),
      100,
    );
  });

  void it('takes exactly the bond plus the posting fee, and exactly the price', async function () {
    const ctx = await setup();
    const now = BigInt(await networkHelpers.time.latest());
    const enc = await encryptCall(ctx.market.address, caller.account.address, true, 200);
    const send = (value: bigint) =>
      ctx.market.write.post([TOKEN, now + 2n * HOUR, BNB(0.01), enc.up, enc.move, enc.inputProof], {
        account: caller.account,
        value,
      });
    await assert.rejects(send(BNB(0.01))); // the bond without the fee
    await assert.rejects(send(payFor(BNB(0.01)) + 1n));
    await send(payFor(BNB(0.01)));
    await assert.rejects(ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.005) }));
    await assert.rejects(ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.02) }));
    await ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.01) });
    assert.equal(await balance(ctx.market.address), BNB(0.02) + POST_FEE);
  });

  // ---------------------------------------------------------------- verdicts and money

  void it('right call: caller gets the fees minus 10% plus the bond back; the treasury gets 10% and the posting fee', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    await ctx.market.write.buy([call.id], { account: buyerB.account, value: BNB(0.01) });
    const callerBefore = await balance(caller.account.address);
    const treasuryBefore = await balance(treasury.account.address);

    await settleWith(ctx, call, 600, 613); // +2.16% >= 2%
    assert.equal(await finalize(ctx, call.id), true);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Right);
    assert.equal(await balance(caller.account.address), callerBefore + BNB(0.01) + BNB(0.018));
    assert.equal(await balance(treasury.account.address), treasuryBefore + BNB(0.002) + POST_FEE);
    assert.equal(await balance(ctx.market.address), 0n);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), {
      posted: 1,
      right: 1,
      wrong: 0,
      voided: 0,
    });
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
  });

  void it('wrong call that was sold: buyers are refunded in full and the bond is burned', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    const buyerBefore = await balance(buyerA.account.address);
    const burnBefore = await balance(BURN);
    const callerBefore = await balance(caller.account.address);
    const treasuryBefore = await balance(treasury.account.address);

    await settleWith(ctx, call, 600, 611); // +1.83% < 2%
    assert.equal(await finalize(ctx, call.id), false);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Wrong);
    assert.equal(await balance(BURN), burnBefore + BNB(0.01));
    assert.equal(await balance(caller.account.address), callerBefore);
    assert.equal(await balance(treasury.account.address), treasuryBefore + POST_FEE);
    await ctx.market.write.refund([call.id, buyerA.account.address], { account: outsider.account });
    assert.equal(await balance(buyerA.account.address), buyerBefore + BNB(0.01));
    assert.equal(await balance(ctx.market.address), 0n);
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
    await assert.rejects(ctx.market.write.refund([call.id, buyerB.account.address]));
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), {
      posted: 1,
      right: 0,
      wrong: 1,
      voided: 0,
    });
  });

  void it('is judged only at the end: a price that passed the target and fell back makes the call wrong', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    const entryRound = await pushAt(ctx, 600, call.postedAt + 300n);
    await pushAt(ctx, 660, call.postedAt + 1800n); // +10% on the way
    const exitRound = await pushAt(ctx, 603, call.expiry + 300n); // +0.5% at the end
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    assert.equal(await finalize(ctx, call.id), false);
  });

  void it('down call is judged on the fall; an unsold wrong call still counts, its bond goes back and the fee is kept', async function () {
    const ctx = await setup();
    const right = await post(ctx, false, 150, BNB(0.001));
    await settleWith(ctx, right, 600, 590); // -1.67%
    assert.equal(await finalize(ctx, right.id), true);

    const burnBefore = await balance(BURN);
    const wrong = await post(ctx, false, 150, BNB(0.001));
    const callerBefore = await balance(caller.account.address);
    const treasuryBefore = await balance(treasury.account.address);
    await settleWith(ctx, wrong, 600, 605); // went up
    assert.equal(await finalize(ctx, wrong.id), false);
    assert.equal(await balance(BURN), burnBefore);
    assert.equal(await balance(caller.account.address), callerBefore + MIN_BOND);
    assert.equal(await balance(treasury.account.address), treasuryBefore + POST_FEE);
    assert.equal(await balance(ctx.market.address), 0n);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), {
      posted: 2,
      right: 1,
      wrong: 1,
      voided: 0,
    });
  });

  void it('rejects settlement rounds that are not the first after posting and after expiry', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    const entryRound = await pushAt(ctx, 600, call.postedAt + 300n);
    const laterEntry = await pushAt(ctx, 610, call.postedAt + 600n);
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, entryRound])); // not expired yet
    const firstExit = await pushAt(ctx, 650, call.expiry + 300n);
    const laterExit = await pushAt(ctx, 700, call.expiry + 600n);

    await assert.rejects(ctx.market.write.settle([call.id, entryRound, laterExit]));
    await assert.rejects(ctx.market.write.settle([call.id, laterEntry, firstExit]));
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, laterEntry])); // before expiry
    await assert.rejects(ctx.market.write.settle([call.id, 1n, firstExit])); // from before posting
    await ctx.market.write.settle([call.id, entryRound, firstExit]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Settling);
  });

  void it('rejects a forged result or a result without the call', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await settleWith(ctx, call, 600, 590);
    const c = await ctx.market.read.getCall([call.id]);
    const { values, args } = await publicDecrypt([c.right, c.up, c.moveBps]);
    assert.equal(values[0], false);
    const real = args.abiEncodedCleartexts as Hex;
    const flipRight = ('0x' + '0'.repeat(63) + '1' + real.slice(66)) as Hex; // claim "right"
    const flipDir = (real.slice(0, 66) + '0'.repeat(64) + real.slice(130)) as Hex; // claim "down"
    for (const forged of [flipRight, flipDir]) {
      assert.notEqual(forged, real);
      await assert.rejects(ctx.market.write.finalize([call.id, forged, args.decryptionProof as Hex]));
    }
    // The call is decryptable now, but publishing it on its own is only for void calls.
    const callOnly = await publicDecrypt([c.up, c.moveBps]);
    await assert.rejects(
      ctx.market.write.reveal([
        call.id,
        callOnly.args.abiEncodedCleartexts as Hex,
        callOnly.args.decryptionProof as Hex,
      ]),
    );
    // A valid proof for the result alone is not enough: the call must be published with it.
    const only = await publicDecrypt([c.right]);
    await assert.rejects(
      ctx.market.write.finalize([call.id, only.args.abiEncodedCleartexts as Hex, only.args.decryptionProof as Hex]),
    );
    await ctx.market.write.finalize([call.id, real, args.decryptionProof as Hex]);
  });

  void it('publishes the call once it is over, so anyone can check the verdict', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 250);
    let c = await ctx.market.read.getCall([call.id]);
    await assert.rejects(fhevm.helpers.decryptPublicUint16({ euint16: c.moveBps })); // sealed while it runs
    assert.equal(c.revealed, false);
    await settleWith(ctx, call, 600, 610); // +1.67% < 2.5%
    c = await ctx.market.read.getCall([call.id]);
    assert.equal(await fhevm.helpers.decryptPublicUint16({ euint16: c.moveBps }), 250); // anyone, after settlement
    assert.equal(await finalize(ctx, call.id), false);
    c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.revealed, true);
    assert.equal(c.revealedUp, true);
    assert.equal(c.revealedMoveBps, 250);
    assert.equal(c.entryPrice, PRICE(600));
    assert.equal(c.exitPrice, PRICE(610));

    const small = await post(ctx, false, 5); // raised to the 1% floor, and published as such
    await settleWith(ctx, small, 600, 590);
    assert.equal(await finalize(ctx, small.id), true);
    c = await ctx.market.read.getCall([small.id]);
    assert.equal(c.revealedUp, false);
    assert.equal(c.revealedMoveBps, 100);
  });

  // ---------------------------------------------------------------- void

  void it('voids the call and refunds everyone when the end price is stale; the void call is published once', async function () {
    const ctx = await setup();
    const call = await post(ctx, false, 300, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    const callerBefore = await balance(caller.account.address);
    const entryRound = await pushAt(ctx, 600, call.postedAt + 300n);
    const exitRound = await pushAt(ctx, 700, call.expiry + 3n * HOUR); // 3 h after expiry: too late
    await assert.rejects(ctx.market.write.voidWithoutPrice([call.id])); // a price exists: settle decides, not voidWithoutPrice
    await ctx.market.write.settle([call.id, entryRound, exitRound]);

    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.status, Status.Void);
    assert.equal(await balance(caller.account.address), callerBefore + BNB(0.01) + POST_FEE); // bond and fee back
    await ctx.market.write.refund([call.id, buyerA.account.address]);
    assert.equal(await balance(ctx.market.address), 0n);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), {
      posted: 1,
      right: 0,
      wrong: 0,
      voided: 1,
    });

    const { args } = await publicDecrypt([c.up, c.moveBps]);
    const real = args.abiEncodedCleartexts as Hex;
    const forged = ('0x' + '0'.repeat(63) + '1' + real.slice(66)) as Hex; // claim "up"
    await assert.rejects(ctx.market.write.reveal([call.id, forged, args.decryptionProof as Hex]));
    await ctx.market.write.reveal([call.id, real, args.decryptionProof as Hex]);
    const r = await ctx.market.read.getCall([call.id]);
    assert.deepEqual([r.revealed, r.revealedUp, r.revealedMoveBps], [true, false, 300]);
    await assert.rejects(ctx.market.write.reveal([call.id, real, args.decryptionProof as Hex]));

    const open = await post(ctx, true, 200);
    await assert.rejects(ctx.market.write.reveal([open.id, real, args.decryptionProof as Hex]));
  });

  void it('voids the call when the start price came too late or only after the end', async function () {
    // First round 3 hours after posting (limit 2 h).
    let ctx = await setup();
    let call = await post(ctx, true, 200, BNB(0.01), 5n);
    const lateEntry = await pushAt(ctx, 600, call.postedAt + 3n * HOUR);
    let exitRound = await pushAt(ctx, 650, call.expiry + 300n);
    await ctx.market.write.settle([call.id, lateEntry, exitRound]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);

    // No round at all between posting and the end: the first round after posting is after the end.
    ctx = await setup();
    call = await post(ctx, true, 200, BNB(0.01), 1n);
    exitRound = await pushAt(ctx, 650, call.expiry + 300n);
    await ctx.market.write.settle([call.id, exitRound, exitRound]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);
  });

  void it('a call settles once: no second settle, finalize or void, so nothing is paid twice', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    // Another caller's running call keeps BNB in the contract: a second payout would come out of it.
    const other = await encryptCall(ctx.market.address, outsider.account.address, true, 200);
    await ctx.market.write.post([OTHER, call.expiry, BNB(0.01), other.up, other.move, other.inputProof], {
      account: outsider.account,
      value: payFor(BNB(0.01)),
    });
    const c0 = await ctx.market.read.getCall([call.id]);
    await assert.rejects(ctx.market.write.finalize([call.id, '0x', '0x']), /NotSettling/); // not settled yet
    assert.equal(c0.status, Status.Open);

    const entryRound = await pushAt(ctx, 600, call.postedAt + 300n);
    const exitRound = await pushAt(ctx, 613, call.expiry + 300n);
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, exitRound]), /NotOpen/);

    const c = await ctx.market.read.getCall([call.id]);
    const { args } = await publicDecrypt([c.right, c.up, c.moveBps]);
    const proof = [call.id, args.abiEncodedCleartexts as Hex, args.decryptionProof as Hex] as const;
    await ctx.market.write.finalize(proof);
    const callerAfter = await balance(caller.account.address);
    await assert.rejects(ctx.market.write.finalize(proof), /NotSettling/); // the same valid proof again
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, exitRound]), /NotOpen/); // cannot be reopened
    assert.equal(await balance(caller.account.address), callerAfter);

    // The unpriced call is voided once; its bond cannot be taken out again.
    await networkHelpers.time.increaseTo(call.expiry + 2n * HOUR + 1n);
    await ctx.market.write.voidWithoutPrice([call.id + 1n]);
    await assert.rejects(ctx.market.write.voidWithoutPrice([call.id + 1n]), /NotOpen/);
    assert.equal(await balance(ctx.market.address), 0n);
    assert.equal((await ctx.market.read.recordOf([outsider.account.address])).voided, 1);
  });

  void it('voids a call when no price arrives at all', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.expiry + HOUR);
    await assert.rejects(ctx.market.write.voidWithoutPrice([call.id]));
    await networkHelpers.time.increaseTo(call.expiry + 2n * HOUR + 1n);
    await ctx.market.write.voidWithoutPrice([call.id]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);
  });

  void it('a caller or buyer contract that rejects BNB cannot block settlement or refunds', async function () {
    const ctx = await setup();
    const hostileCaller = await viem.deployContract('HostileAccount', [ctx.market.address]);
    const hostileBuyer = await viem.deployContract('HostileAccount', [ctx.market.address]);
    const now = BigInt(await networkHelpers.time.latest());
    const expiry = now + 2n * HOUR;
    const enc = await encryptCall(ctx.market.address, hostileCaller.address, true, 200);
    await hostileCaller.write.post([TOKEN, expiry, BNB(0.01), enc.up, enc.move, enc.inputProof], {
      value: payFor(BNB(0.01)),
    });
    await hostileBuyer.write.buy([0n], { value: BNB(0.01) });
    await ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.01) });
    await hostileCaller.write.setMode([2]); // burns all gas on receive
    await hostileBuyer.write.setMode([1]); // reverts on receive

    // Stale end price: the call is voided and the hostile caller's bond cannot be pushed.
    const postedAt = (await ctx.market.read.getCall([0n])).postedAt;
    const entryRound = await pushAt(ctx, 600, postedAt + 300n);
    const exitRound = await pushAt(ctx, 650, expiry + 3n * HOUR);
    const settleTx = await ctx.market.write.settle([0n, entryRound, exitRound]);
    const { gasUsed } = await publicClient.getTransactionReceipt({ hash: settleTx });
    assert.ok(
      gasUsed < 500_000n,
      `settling cost ${gasUsed.toString()} gas: a hostile recipient must not make it expensive`,
    );
    assert.equal((await ctx.market.read.getCall([0n])).status, Status.Void);
    assert.equal(await ctx.market.read.owed([hostileCaller.address]), payFor(BNB(0.01)));

    // The honest buyer is refunded; the hostile buyer's refund is held, not lost.
    const before = await balance(buyerA.account.address);
    await ctx.market.write.refund([0n, buyerA.account.address], { account: outsider.account });
    assert.equal(await balance(buyerA.account.address), before + BNB(0.01));
    await ctx.market.write.refund([0n, hostileBuyer.address]);
    assert.equal(await ctx.market.read.owed([hostileBuyer.address]), BNB(0.01));

    await assert.rejects(hostileBuyer.write.withdraw(), /TransferFailed/); // still rejecting: the amount stays owed
    assert.equal(await ctx.market.read.owed([hostileBuyer.address]), BNB(0.01));
    await hostileBuyer.write.setMode([0]);
    await hostileBuyer.write.withdraw();
    assert.equal(await balance(hostileBuyer.address), BNB(0.01));
    assert.equal(await ctx.market.read.owed([hostileBuyer.address]), 0n);
    await assert.rejects(hostileBuyer.write.withdraw());
  });

  // ---------------------------------------------------------------- names and limits

  void it('names: set, unique ignoring case, renaming frees the old one, bad names refused', async function () {
    const ctx = await setup();
    await ctx.market.write.setName(['Moon_Lady'], { account: caller.account });
    assert.equal(await ctx.market.read.nameOf([caller.account.address]), 'Moon_Lady');
    await assert.rejects(ctx.market.write.setName(['moon_lady'], { account: buyerA.account }));
    await ctx.market.write.setName(['月亮姐'], { account: caller.account });
    assert.equal(await ctx.market.read.nameOf([caller.account.address]), '月亮姐');
    await ctx.market.write.setName(['MOON_LADY'], { account: buyerA.account }); // freed by the rename
    await assert.rejects(ctx.market.write.setName(['月亮姐'], { account: buyerB.account }));
    for (const bad of ['ab', 'has space', 'a'.repeat(33), '<script>', 'x"y']) {
      await assert.rejects(ctx.market.write.setName([bad], { account: buyerB.account }), bad);
    }
  });

  void it('blocks a second running call on the same feed, own purchases and late purchases', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await assert.rejects(post(ctx, false, 200));
    await assert.rejects(ctx.market.write.buy([call.id], { account: caller.account, value: BNB(0.01) }));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    await assert.rejects(ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) }));
    await networkHelpers.time.increaseTo(call.expiry);
    await assert.rejects(ctx.market.write.buy([call.id], { account: buyerB.account, value: BNB(0.01) }));
    await networkHelpers.time.increase(2);
    await post(ctx, false, 200); // allowed once the first one has expired
  });

  void it('rejects bad parameters and an input proof made for someone else', async function () {
    const ctx = await setup();
    const now = BigInt(await networkHelpers.time.latest());
    const enc = await encryptCall(ctx.market.address, caller.account.address, true, 200);
    const args = (feed: Hex, expiry: bigint, price: bigint) =>
      ctx.market.write.post([feed, expiry, price, enc.up, enc.move, enc.inputProof], {
        account: caller.account,
        value: payFor(price),
      });
    await assert.rejects(args(TOKEN, now + HOUR - 60n, BNB(0.01)));
    await assert.rejects(args(TOKEN, now + 31n * 24n * HOUR, BNB(0.01)));
    await assert.rejects(args(TOKEN, now + 2n * HOUR, 0n));
    await assert.rejects(
      ctx.market.write.post([TOKEN, now + 2n * HOUR, BNB(0.01), enc.up, enc.move, enc.inputProof], {
        account: outsider.account,
        value: payFor(BNB(0.01)),
      }),
    );
  });
});
