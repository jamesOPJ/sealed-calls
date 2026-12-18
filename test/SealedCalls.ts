import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, type Hex } from 'viem';

const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const PRICE = (n: number) => BigInt(Math.round(n * 1e8));
const HOUR = 3600n;
const BURN = getAddress('0x000000000000000000000000000000000000dEaD');
const Status = { Open: 0, Settling: 1, Right: 2, Wrong: 3, Void: 4 } as const;

void describe('SealedCalls', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [deployer, caller, buyerA, buyerB, outsider, treasury] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  const handleOf = (v: unknown): Hex =>
    (typeof v === 'string' ? v : ((v as { bytes32Hex?: string }).bytes32Hex ?? (v as { handle?: string }).handle)) as Hex;

  async function setup() {
    const usdc = await viem.deployContract('TestUSDC');
    const feed = await viem.deployContract('MockAggregator');
    const market = await viem.deployContract('SealedCalls', [usdc.address, treasury.account.address, USDC(1), [feed.address]]);
    for (const w of [caller, buyerA, buyerB, outsider]) {
      await usdc.write.faucet({ account: w.account });
      await usdc.write.approve([market.address, USDC(1_000_000)], { account: w.account });
    }
    const now = BigInt(await networkHelpers.time.latest());
    await feed.write.push([PRICE(600), now - 60n]);
    return { usdc, feed, market };
  }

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

  async function post(
    ctx: Awaited<ReturnType<typeof setup>>,
    up: boolean,
    moveBps: number,
    priceUsdc = 5,
    hours = 2n,
  ): Promise<{ id: bigint; postedAt: bigint; expiry: bigint }> {
    const now = BigInt(await networkHelpers.time.latest());
    const expiry = now + hours * HOUR + 10n;
    const enc = await encryptCall(ctx.market.address, caller.account.address, up, moveBps);
    await ctx.market.write.post([ctx.feed.address, expiry, USDC(priceUsdc), enc.up, enc.move, enc.inputProof], {
      account: caller.account,
    });
    const id = (await ctx.market.read.callCount()) - 1n;
    const c = await ctx.market.read.getCall([id]);
    return { id, postedAt: c.postedAt, expiry };
  }

  // Pushes an entry round 5 minutes after posting and an exit round 5 minutes after expiry, then settles.
  async function settleWith(ctx: Awaited<ReturnType<typeof setup>>, call: { id: bigint; postedAt: bigint; expiry: bigint }, entry: number, exit: number) {
    await networkHelpers.time.increaseTo(call.expiry + 300n);
    const entryRound = await pushAndId(ctx, entry, call.postedAt + 300n);
    const exitRound = await pushAndId(ctx, exit, call.expiry + 300n);
    await ctx.market.write.settle([call.id, entryRound, exitRound]);
  }

  async function pushAndId(ctx: Awaited<ReturnType<typeof setup>>, answer: number, at: bigint): Promise<bigint> {
    await ctx.feed.write.push([PRICE(answer), at]);
    return (1n << 64n) | (await ctx.feed.read.latestAggregatorRound());
  }

  async function finalize(ctx: Awaited<ReturnType<typeof setup>>, id: bigint) {
    const c = await ctx.market.read.getCall([id]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: c.right });
    await ctx.market.write.finalize([id, checkSignaturesArgs.abiEncodedCleartexts, checkSignaturesArgs.decryptionProof]);
    return clearValue;
  }

  void it('lets the caller and a paying buyer decrypt the call, and nobody else', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 250);
    const c = await ctx.market.read.getCall([call.id]);

    assert.equal(await fhevm.helpers.decryptBool({ ebool: c.up, contractAddress: ctx.market.address, userAddress: caller.account.address }), true);
    assert.equal(
      await fhevm.helpers.decryptUint16({ euint16: c.moveBps, contractAddress: ctx.market.address, userAddress: caller.account.address }),
      250,
    );

    await assert.rejects(
      fhevm.helpers.decryptUint16({ euint16: c.moveBps, contractAddress: ctx.market.address, userAddress: outsider.account.address }),
    );

    await ctx.market.write.buy([call.id], { account: buyerA.account });
    assert.equal(
      await fhevm.helpers.decryptUint16({ euint16: c.moveBps, contractAddress: ctx.market.address, userAddress: buyerA.account.address }),
      250,
    );
    await assert.rejects(
      fhevm.helpers.decryptUint16({ euint16: c.moveBps, contractAddress: ctx.market.address, userAddress: outsider.account.address }),
    );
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

  void it('right call: caller gets the fees minus 10% plus the bond back', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, 5);
    await ctx.market.write.buy([call.id], { account: buyerA.account });
    await ctx.market.write.buy([call.id], { account: buyerB.account });
    const before = await ctx.usdc.read.balanceOf([caller.account.address]);

    await settleWith(ctx, call, 600, 613); // +2.16% >= 2%
    assert.equal(await finalize(ctx, call.id), true);

    const c = await ctx.market.read.getCall([call.id]);
    assert.equal(c.status, Status.Right);
    assert.equal(await ctx.usdc.read.balanceOf([caller.account.address]), before + USDC(5) + USDC(9));
    assert.equal(await ctx.usdc.read.balanceOf([treasury.account.address]), USDC(1));
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 1, wrong: 0, voided: 0 });
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
  });

  void it('wrong call: buyers are refunded in full and the bond is burned', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, 5);
    await ctx.market.write.buy([call.id], { account: buyerA.account });
    const buyerBefore = await ctx.usdc.read.balanceOf([buyerA.account.address]);

    await settleWith(ctx, call, 600, 611); // +1.83% < 2%
    assert.equal(await finalize(ctx, call.id), false);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Wrong);
    assert.equal(await ctx.usdc.read.balanceOf([BURN]), USDC(5));
    await ctx.market.write.refund([call.id, buyerA.account.address], { account: outsider.account });
    assert.equal(await ctx.usdc.read.balanceOf([buyerA.account.address]), buyerBefore + USDC(5));
    await assert.rejects(ctx.market.write.refund([call.id, buyerA.account.address]));
    await assert.rejects(ctx.market.write.refund([call.id, buyerB.account.address]));
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 0, wrong: 1, voided: 0 });
  });

  void it('down call is judged on the fall, and an unsold wrong call still counts and burns the minimum bond', async function () {
    const ctx = await setup();
    const right = await post(ctx, false, 150, 0.5);
    await settleWith(ctx, right, 600, 590); // -1.67%
    assert.equal(await finalize(ctx, right.id), true);

    const wrong = await post(ctx, false, 150, 0.5);
    await settleWith(ctx, wrong, 600, 605); // went up
    assert.equal(await finalize(ctx, wrong.id), false);
    assert.equal(await ctx.usdc.read.balanceOf([BURN]), USDC(1)); // bond = max(price, minBond)
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 2, right: 1, wrong: 1, voided: 0 });
  });

  void it('rejects a settlement round that is not the first one after expiry', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await networkHelpers.time.increaseTo(call.expiry + 900n);
    const entryRound = await pushAndId(ctx, 600, call.postedAt + 300n);
    const firstExit = await pushAndId(ctx, 650, call.expiry + 300n);
    const laterExit = await pushAndId(ctx, 700, call.expiry + 600n);
    const beforeExpiry = entryRound;

    await assert.rejects(ctx.market.write.settle([call.id, entryRound, laterExit]));
    await assert.rejects(ctx.market.write.settle([call.id, entryRound, beforeExpiry]));
    await ctx.market.write.settle([call.id, entryRound, firstExit]);
    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Settling);
  });

  void it('rejects a forged result', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await settleWith(ctx, call, 600, 590);
    const c = await ctx.market.read.getCall([call.id]);
    const { checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: c.right });
    const forged = ('0x' + '0'.repeat(63) + '1') as Hex; // abi.encode(true)
    assert.notEqual(checkSignaturesArgs.abiEncodedCleartexts, forged);
    await assert.rejects(ctx.market.write.finalize([call.id, forged, checkSignaturesArgs.decryptionProof]));
  });

  void it('voids the call and refunds everyone when the price feed is stale', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200, 5);
    await ctx.market.write.buy([call.id], { account: buyerA.account });
    const callerBefore = await ctx.usdc.read.balanceOf([caller.account.address]);

    await networkHelpers.time.increaseTo(call.expiry + 3n * HOUR);
    const entryRound = await pushAndId(ctx, 600, call.postedAt + 300n);
    const exitRound = await pushAndId(ctx, 700, call.expiry + 3n * HOUR); // 3h after expiry: too late
    await ctx.market.write.settle([call.id, entryRound, exitRound]);

    assert.equal((await ctx.market.read.getCall([call.id])).status, Status.Void);
    assert.equal(await ctx.usdc.read.balanceOf([caller.account.address]), callerBefore + USDC(5));
    await ctx.market.write.refund([call.id, buyerA.account.address]);
    assert.deepEqual(await ctx.market.read.recordOf([caller.account.address]), { posted: 1, right: 0, wrong: 0, voided: 1 });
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

  void it('blocks a second running call on the same feed, own purchases and late purchases', async function () {
    const ctx = await setup();
    const call = await post(ctx, true, 200);
    await assert.rejects(post(ctx, false, 200));
    await assert.rejects(ctx.market.write.buy([call.id], { account: caller.account }));
    await ctx.market.write.buy([call.id], { account: buyerA.account });
    await assert.rejects(ctx.market.write.buy([call.id], { account: buyerA.account }));
    await networkHelpers.time.increaseTo(call.expiry);
    await assert.rejects(ctx.market.write.buy([call.id], { account: buyerB.account }));
    await networkHelpers.time.increase(2);
    await post(ctx, false, 200); // allowed once the first one has expired
  });

  void it('rejects bad parameters', async function () {
    const ctx = await setup();
    const now = BigInt(await networkHelpers.time.latest());
    const enc = await encryptCall(ctx.market.address, caller.account.address, true, 200);
    const args = (feed: Hex, expiry: bigint, price: bigint) =>
      ctx.market.write.post([feed, expiry, price, enc.up, enc.move, enc.inputProof], { account: caller.account });
    await assert.rejects(args(outsider.account.address, now + 2n * HOUR, USDC(1)));
    await assert.rejects(args(ctx.feed.address, now + HOUR - 60n, USDC(1)));
    await assert.rejects(args(ctx.feed.address, now + 31n * 24n * HOUR, USDC(1)));
    await assert.rejects(args(ctx.feed.address, now + 2n * HOUR, 0n));
    // The input proof is bound to the caller: someone else cannot post it.
    await assert.rejects(
      ctx.market.write.post([ctx.feed.address, now + 2n * HOUR, USDC(1), enc.up, enc.move, enc.inputProof], { account: outsider.account }),
    );
    assert.ok(publicClient);
    assert.ok(deployer);
  });
});
