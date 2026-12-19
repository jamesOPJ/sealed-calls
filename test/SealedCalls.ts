import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, parseEther, type Hex } from 'viem';

const BNB = (n: number) => parseEther(String(n));
const PRICE = (n: number) => BigInt(Math.round(n * 1e8));
const HOUR = 3600n;
const MIN_BOND = BNB(0.002);
const BURN = getAddress('0x000000000000000000000000000000000000dEaD');
const Status = { Open: 0, Settling: 1, Right: 2, Wrong: 3, Void: 4 } as const;

void describe('SealedCalls', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [, caller, buyerA, buyerB, outsider, treasury] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const balance = (address: Hex) => publicClient.getBalance({ address });

  const handleOf = (v: unknown): Hex =>
    (typeof v === 'string' ? v : ((v as { bytes32Hex?: string }).bytes32Hex ?? (v as { handle?: string }).handle)) as Hex;

  async function setup() {
    const feed = await viem.deployContract('MockAggregator');
    const market = await viem.deployContract('SealedCalls', [treasury.account.address, MIN_BOND, [feed.address]]);
    const now = BigInt(await networkHelpers.time.latest());
    await feed.write.push([PRICE(600), now - 60n]);
    return { feed, market };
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

  async function post(ctx: Ctx, up: boolean, moveBps: number, price = BNB(0.01), hours = 2n): Promise<PostedCall> {
    const now = BigInt(await networkHelpers.time.latest());
    const expiry = now + hours * HOUR + 10n;
    const enc = await encryptCall(ctx.market.address, caller.account.address, up, moveBps);
    await ctx.market.write.post([ctx.feed.address, expiry, price, enc.up, enc.move, enc.inputProof], {
      account: caller.account,
      value: bondFor(price),
    });
    const id = (await ctx.market.read.callCount()) - 1n;
    const c = await ctx.market.read.getCall([id]);
    return { id, postedAt: c.postedAt, expiry };
  }

  async function pushAndId(ctx: Ctx, answer: number, at: bigint): Promise<bigint> {
    await ctx.feed.write.push([PRICE(answer), at]);
    return (1n << 64n) | (await ctx.feed.read.latestAggregatorRound());
  }

  // Pushes an entry round 5 minutes after posting and an exit round 5 minutes after expiry, then settles once the
  // touch grace period (1 hour after expiry) is over.
  async function settleWith(ctx: Ctx, call: PostedCall, entry: number, exit: number) {
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const entryRound = await pushAndId(ctx, entry, call.postedAt + 300n);
    const exitRound = await pushAndId(ctx, exit, call.expiry + 300n);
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

  void it('lets the caller and a paying buyer decrypt the call, and nobody else', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 250);
    const c = await ctx.market.read.getCall([call.id]);
    const as = (user: Hex) => ({ contractAddress: ctx.market.address, userAddress: user });

    assert.equal(await fhevm.helpers.decryptBool({ ebool: c.up, ...as(caller.account.address) }), true);
    assert.equal(await fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(caller.account.address) }), 250);
    await assert.rejects(fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(outsider.account.address) }));

    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    assert.equal(await fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(buyerA.account.address) }), 250);
    await assert.rejects(fhevm.helpers.decryptUint16({ euint16: c.moveBps, ...as(outsider.account.address) }));
  });

  void it('raises a target below the minimum move to 1% under encryption', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 5);
    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(
      await fhevm.helpers.decryptUint16({ euint16: c.moveBps, contractAddress: ctx.market.address, userAddress: caller.account.address }),
      100,
    );
  });

  void it('takes exactly the bond and exactly the price', async function () {
    const ctx = await setup();
    const now = BigInt(await networkHelpers.time.latest());
    const enc = await encryptCall(ctx.market.address, caller.account.address, true, 200);
    const send = (value: bigint) =>
      ctx.market.write.post([ctx.feed.address, now + 2n * HOUR, BNB(0.01), enc.up, enc.move, enc.inputProof], { account: caller.account, value });
    await assert.rejects(send(BNB(0.009)));
    await assert.rejects(send(BNB(0.011)));
    await send(BNB(0.01));
    await assert.rejects(ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.005) }));
    await assert.rejects(ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.02) }));
    await ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.01) });
    assert.equal(await balance(ctx.market.address), BNB(0.02));
  });

  void it('right call: caller gets the fees minus 10% plus the bond back', async function () {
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
    assert.equal(await balance(treasury.account.address), treasuryBefore + BNB(0.002));
    assert.equal(await balance(ctx.market.address), 0n);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 1, wrong: 0, voided: 0 });
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
  });

  void it('wrong call: buyers are refunded in full and the bond is burned', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    const buyerBefore = await balance(buyerA.account.address);
    const burnBefore = await balance(BURN);

    await settleWith(ctx, call, 600, 611); // +1.83% < 2%
    assert.equal(await finalize(ctx, call.id), false);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Wrong);
    assert.equal(await balance(BURN), burnBefore + BNB(0.01));
    await ctx.market.write.refund([call.id, buyerA.account.address], { account: outsider.account });
    assert.equal(await balance(buyerA.account.address), buyerBefore + BNB(0.01));
    assert.equal(await balance(ctx.market.address), 0n);
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
    await assert.rejects(ctx.market.write.refund([call.id, buyerB.account.address]));
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 0, wrong: 1, voided: 0 });
  });

  void it('down call is judged on the fall, and an unsold wrong call still counts and burns the minimum bond', async function () {
    const ctx = await setup();
    const right = await post(ctx, false, 150, BNB(0.001));
    await settleWith(ctx, right, 600, 590); // -1.67%
    assert.equal(await finalize(ctx, right.id), true);

    const burnBefore = await balance(BURN);
    const wrong = await post(ctx, false, 150, BNB(0.001));
    await settleWith(ctx, wrong, 600, 605); // went up
    assert.equal(await finalize(ctx, wrong.id), false);
    assert.equal(await balance(BURN), burnBefore + MIN_BOND);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 2, right: 1, wrong: 1, voided: 0 });
  });

  void it('rejects a settlement round that is not the first one after expiry', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const entryRound = await pushAndId(ctx, 600, call.postedAt + 300n);
    const firstExit = await pushAndId(ctx, 650, call.expiry + 300n);
    const laterExit = await pushAndId(ctx, 700, call.expiry + 600n);

    await assert.rejects(ctx.market.write.settle([call.id, entryRound, laterExit]));
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, entryRound]));
    await ctx.market.write.settle([call.id, entryRound, firstExit]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Settling);
  });

  void it('rejects a forged result', async function () {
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
    // A valid proof for the result alone is not enough: the call must be published with it.
    const only = await publicDecrypt([c.right]);
    await assert.rejects(ctx.market.write.finalize([call.id, only.args.abiEncodedCleartexts as Hex, only.args.decryptionProof as Hex]));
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

    const small = await post(ctx, false, 5); // raised to the 1% floor, and published as such
    await settleWith(ctx, small, 600, 590);
    assert.equal(await finalize(ctx, small.id), true);
    c = await ctx.market.read.getCall([small.id]);
    assert.equal(c.revealedUp, false);
    assert.equal(c.revealedMoveBps, 100);
  });

  void it('a void call can be published too, once', async function () {
    const ctx = await setup();
    const call = await post(ctx, false, 300);
    await networkHelpers.time.increaseTo(call.expiry + 3n * HOUR);
    const entryRound = await pushAndId(ctx, 600, call.postedAt + 300n);
    const exitRound = await pushAndId(ctx, 700, call.expiry + 3n * HOUR); // too late: void
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.status, Status.Void);
    const { args } = await publicDecrypt([c.up, c.moveBps]);
    const real = args.abiEncodedCleartexts as Hex;
    const forged = ('0x' + '0'.repeat(63) + '1' + real.slice(66)) as Hex; // claim "up"
    await assert.rejects(ctx.market.write.reveal([call.id, forged, args.decryptionProof as Hex]));
    await ctx.market.write.reveal([call.id, real, args.decryptionProof as Hex]);
    const r = await ctx.market.read.getCall([call.id]);
    assert.equal(r.revealed, true);
    assert.equal(r.revealedUp, false);
    assert.equal(r.revealedMoveBps, 300);
    await assert.rejects(ctx.market.write.reveal([call.id, args.abiEncodedCleartexts as Hex, args.decryptionProof as Hex]));

    const open = await post(ctx, true, 200);
    const o = await ctx.market.read.getCall([open.id]);
    await assert.rejects(ctx.market.write.reveal([open.id, args.abiEncodedCleartexts as Hex, args.decryptionProof as Hex]));
    void o;
  });

  void it('voids the call and refunds everyone when the price feed is stale', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, BNB(0.01));
    await ctx.market.write.buy([call.id], { account: buyerA.account, value: BNB(0.01) });
    const callerBefore = await balance(caller.account.address);

    await networkHelpers.time.increaseTo(call.expiry + 3n * HOUR);
    const entryRound = await pushAndId(ctx, 600, call.postedAt + 300n);
    const exitRound = await pushAndId(ctx, 700, call.expiry + 3n * HOUR); // 3h after expiry: too late
    await ctx.market.write.settle([call.id, entryRound, exitRound]);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);
    assert.equal(await balance(caller.account.address), callerBefore + BNB(0.01));
    await ctx.market.write.refund([call.id, buyerA.account.address]);
    assert.equal(await balance(ctx.market.address), 0n);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 0, wrong: 0, voided: 1 });
  });

  void it('voids the call when the start price came too late', async function () {
    // First Chainlink round 3 hours after posting (limit 2 h): touching is refused and settlement voids the call.
    let ctx = await setup();
    let call = await post(ctx, true, 200, BNB(0.01), 5n);
    await networkHelpers.time.increaseTo(call.postedAt + 3n * HOUR + 600n);
    const lateEntry = await pushAndId(ctx, 600, call.postedAt + 3n * HOUR);
    const high = await pushAndId(ctx, 650, call.postedAt + 3n * HOUR + 300n);
    await assert.rejects(ctx.market.write.touch([call.id, lateEntry, high]));
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    let exitRound = await pushAndId(ctx, 650, call.expiry + 300n);
    await ctx.market.write.settle([call.id, lateEntry, exitRound]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);

    // No round at all between posting and the end: the first round after posting is after the end.
    ctx = await setup();
    call = await post(ctx, true, 200, BNB(0.01), 1n);
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    exitRound = await pushAndId(ctx, 650, call.expiry + 300n);
    await ctx.market.write.settle([call.id, exitRound, exitRound]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);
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
    await hostileCaller.write.post([ctx.feed.address, expiry, BNB(0.01), enc.up, enc.move, enc.inputProof], { value: BNB(0.01) });
    await hostileBuyer.write.buy([0n], { value: BNB(0.01) });
    await ctx.market.write.buy([0n], { account: buyerA.account, value: BNB(0.01) });
    await hostileCaller.write.setMode([2]); // burns all gas on receive
    await hostileBuyer.write.setMode([1]); // reverts on receive

    // Stale exit price: the call is voided and the hostile caller's bond cannot be pushed.
    await networkHelpers.time.increaseTo(expiry + 3n * HOUR);
    const entryRound = await pushAndId(ctx, 600, now + 300n);
    const exitRound = await pushAndId(ctx, 650, expiry + 3n * HOUR);
    const settleTx = await ctx.market.write.settle([0n, entryRound, exitRound]);
    const { gasUsed } = await publicClient.getTransactionReceipt({ hash: settleTx });
    assert.ok(gasUsed < 500_000n, `settling cost ${gasUsed} gas: a hostile recipient must not make it expensive`);
    assert.equal((await ctx.market.read.getCall([0n])).status, Status.Void);
    assert.equal(await ctx.market.read.owed([hostileCaller.address]), BNB(0.01));

    // The honest buyer is refunded; the hostile buyer's refund is held, not lost.
    const before = await balance(buyerA.account.address);
    await ctx.market.write.refund([0n, buyerA.account.address], { account: outsider.account });
    assert.equal(await balance(buyerA.account.address), before + BNB(0.01));
    await ctx.market.write.refund([0n, hostileBuyer.address]);
    assert.equal(await ctx.market.read.owed([hostileBuyer.address]), BNB(0.01));

    await hostileBuyer.write.setMode([0]);
    await hostileBuyer.write.withdraw();
    assert.equal(await balance(hostileBuyer.address), BNB(0.01));
    assert.equal(await ctx.market.read.owed([hostileBuyer.address]), 0n);
    await assert.rejects(hostileBuyer.write.withdraw());
  });

  // ---------------------------------------------------------------- touch counts

  // Entry round 5 minutes after posting, then rounds at the given minutes after posting; touches each in order.
  async function runWindow(ctx: Ctx, call: PostedCall, entry: number, path: Array<[number, number]>) {
    const entryRound = await pushAndId(ctx, entry, call.postedAt + 300n);
    const rounds: bigint[] = [];
    for (const [minute, price] of path) rounds.push(await pushAndId(ctx, price, call.postedAt + BigInt(minute) * 60n));
    return { entryRound, rounds };
  }

  void it('touch counts: an up call that reached the target before expiry is right even if the price fell back', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.postedAt + 40n * 60n);
    // +1%, then +2.17% (reaches the 2% target), then a new low: a later touch must not erase the earlier hit.
    const { entryRound, rounds } = await runWindow(ctx, call, 600, [[20, 606], [30, 613], [35, 594]]);
    for (const r of rounds) await ctx.market.write.touch([call.id, entryRound, r]);
    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.touches, 3);
    assert.equal(c.high, PRICE(613));
    assert.equal(c.low, PRICE(594));
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const exitRound = await pushAndId(ctx, 601, call.expiry + 300n); // back to +0.17% at expiry
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    assert.equal(await finalize(ctx, call.id), true);
  });

  void it('touch counts: a down call is right when a new low reached the target', async function () {
    const ctx = await setup();
    const call = await post(ctx, false, 150);
    await networkHelpers.time.increaseTo(call.postedAt + 40n * 60n);
    const { entryRound, rounds } = await runWindow(ctx, call, 600, [[20, 610], [30, 590]]); // high, then -1.67%
    await ctx.market.write.touch([call.id, entryRound, rounds[0]]);
    await ctx.market.write.touch([call.id, entryRound, rounds[1]]);
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const exitRound = await pushAndId(ctx, 605, call.expiry + 300n);
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    assert.equal(await finalize(ctx, call.id), true);
  });

  void it('touch counts: touches that never reach the target leave the call wrong', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.postedAt + 40n * 60n);
    const { entryRound, rounds } = await runWindow(ctx, call, 600, [[20, 611], [30, 590]]); // +1.83% high, a low
    await ctx.market.write.touch([call.id, entryRound, rounds[0]]);
    await ctx.market.write.touch([call.id, entryRound, rounds[1]]);
    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const exitRound = await pushAndId(ctx, 608, call.expiry + 300n);
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
    assert.equal(await finalize(ctx, call.id), false);
  });

  void it('touch accepts only new highs or lows inside the window, and settlement waits for the grace period', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.postedAt + 40n * 60n);
    const { entryRound, rounds } = await runWindow(ctx, call, 600, [[20, 610], [25, 605], [30, 610]]);
    // A high from before posting would let a caller "prove" a touch that happened before the call existed.
    const beforePosting = await pushAndId(ctx, 700, call.postedAt - 30n);
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, beforePosting]));
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, entryRound])); // the entry itself is not after entry
    await ctx.market.write.touch([call.id, entryRound, rounds[0]]);
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, rounds[1]])); // between low and high
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, rounds[2]])); // equal to the high
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, rounds[0]])); // twice

    await networkHelpers.time.increaseTo(call.expiry + 600n);
    const afterExpiry = await pushAndId(ctx, 700, call.expiry + 300n);
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, afterExpiry])); // outside the window
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, afterExpiry])); // too early: grace period
    const lateHigh = await pushAndId(ctx, 650, call.expiry - 60n); // a round from the window submitted late
    await ctx.market.write.touch([call.id, entryRound, lateHigh]);

    await networkHelpers.time.increaseTo(call.expiry + HOUR + 60n);
    const tooLate = await pushAndId(ctx, 660, call.expiry - 30n); // a new high from the window, but after the grace period
    await assert.rejects(ctx.market.write.touch([call.id, entryRound, tooLate])); // touching is closed
    await ctx.market.write.settle([call.id, entryRound, afterExpiry]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Settling);
  });

  void it('touch fixes the entry round once and refuses a wrong entry round', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.postedAt + 40n * 60n);
    const { entryRound, rounds } = await runWindow(ctx, call, 600, [[20, 606], [30, 612]]);
    await assert.rejects(ctx.market.write.touch([call.id, rounds[0], rounds[1]])); // not the first round after posting
    await ctx.market.write.touch([call.id, entryRound, rounds[0]]);
    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.entryPrice, PRICE(600));
    assert.ok(c.entryAt > call.postedAt);
  });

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
      ctx.market.write.post([feed, expiry, price, enc.up, enc.move, enc.inputProof], { account: caller.account, value: bondFor(price) });
    await assert.rejects(args(outsider.account.address, now + 2n * HOUR, BNB(0.01)));
    await assert.rejects(args(ctx.feed.address, now + HOUR - 60n, BNB(0.01)));
    await assert.rejects(args(ctx.feed.address, now + 31n * 24n * HOUR, BNB(0.01)));
    await assert.rejects(args(ctx.feed.address, now + 2n * HOUR, 0n));
    await assert.rejects(
      ctx.market.write.post([ctx.feed.address, now + 2n * HOUR, BNB(0.01), enc.up, enc.move, enc.inputProof], {
        account: outsider.account,
        value: BNB(0.01),
      }),
    );
  });
});
