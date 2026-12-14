import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { Chip, Outguess, RiggedOutguess, WheelHarness } from "../types";

const FEE = 10_000_000n;
const FAUCET = 100_000_000n;

/** Reference implementation of the wheel scoring. */
function wheelPoints(pick: number, target: number): number {
  const diff = Math.abs(pick - target);
  const d = Math.min(diff, 10 - diff);
  return d === 0 ? 4 : d === 2 ? 2 : d === 4 ? 1 : 0;
}

const BOT_FAVOURITE_CUT = 1312; // out of 65536

/** The uniform slot of a 16-bit random, as the ball uses: floor(r * 10 / 2^16) + 1. */
function uniformSlot(r: number): number {
  return Math.floor((r * 10) / 65536) + 1;
}

/** Reference implementation of a bot pick from two 16-bit randoms: a small lean to 3 (r2 even) and 7 (r2 odd). */
function botPick(r1: number, r2: number): number {
  if (r2 < BOT_FAVOURITE_CUT) return r2 % 2 === 0 ? 3 : 7;
  return uniformSlot(r1);
}

/** HCU use of a transaction, checked against the FHEVM limits (20M per tx, 5M depth). */
function hcu(rc: Parameters<typeof fhevm.computeTransactionHCU>[0]) {
  const info = fhevm.computeTransactionHCU(rc);
  expect(info.globalHCU, "HCU per tx").to.be.below(20_000_000);
  expect(info.maxHCUDepth, "HCU depth").to.be.below(5_000_000);
  const pct = (a: number, b: number) => ((100 * a) / b).toFixed(0);
  return `HCU ${info.globalHCU} (${pct(info.globalHCU, 20_000_000)}% of tx limit), depth ${info.maxHCUDepth} (${pct(info.maxHCUDepth, 5_000_000)}%)`;
}

describe("Outguess", function () {
  let signers: HardhatEthersSigner[];
  let deployer: HardhatEthersSigner;
  let chip: Chip;
  let game: Outguess;
  let chipAddr: string;
  let gameAddr: string;

  before(async function () {
    signers = await ethers.getSigners();
    deployer = signers[0];
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn("This test suite only runs against the FHEVM mock");
      this.skip();
    }
    chip = (await (await ethers.getContractFactory("Chip")).deploy(deployer.address)) as unknown as Chip;
    chipAddr = await chip.getAddress();
    game = (await (
      await ethers.getContractFactory("Outguess")
    ).deploy(chipAddr, deployer.address)) as unknown as Outguess;
    gameAddr = await game.getAddress();
    await (await chip.setMinter(gameAddr)).wait();
  });

  /** Swaps in a game whose "random" slots follow a script (one per bot, then the ball), for exact checks. */
  async function useRigged(draws: number[]) {
    chip = (await (await ethers.getContractFactory("Chip")).deploy(deployer.address)) as unknown as Chip;
    chipAddr = await chip.getAddress();
    const rigged = (await (
      await ethers.getContractFactory("RiggedOutguess")
    ).deploy(chipAddr, deployer.address)) as unknown as RiggedOutguess;
    await (await rigged.setDraws(draws)).wait();
    game = rigged as unknown as Outguess;
    gameAddr = await game.getAddress();
    await (await chip.setMinter(gameAddr)).wait();
  }

  async function fund(s: HardhatEthersSigner) {
    await (await chip.connect(s).faucet()).wait();
    const until = (await time.latest()) + 7 * 24 * 3600;
    await (await chip.connect(s).setOperator(gameAddr, until)).wait();
  }

  async function encPick(s: HardhatEthersSigner, value: number) {
    return fhevm.createEncryptedInput(gameAddr, s.address).add8(value).encrypt();
  }

  async function balanceOf(s: HardhatEthersSigner) {
    const h = await chip.confidentialBalanceOf(s.address);
    if (h === ethers.ZeroHash) return 0n;
    return fhevm.userDecryptEuint(FhevmType.euint64, h, chipAddr, s);
  }

  async function settle(roundId: bigint) {
    const handles = await game.revealHandles(roundId);
    const res = await fhevm.publicDecrypt([...handles]);
    await (await game.finalize(roundId, res.abiEncodedClearValues, res.decryptionProof)).wait();
    return game.getRound(roundId);
  }

  async function joinLive(s: HardhatEthersSigner, value: number) {
    const e = await encPick(s, value);
    await (await game.connect(s).joinLive(e.handles[0], e.inputProof)).wait();
  }

  async function closeLive() {
    const id = await game.liveRound();
    await time.increase(301);
    await (await game.close(id)).wait();
    return id;
  }

  async function myPoints(id: bigint, s: HardhatEthersSigner) {
    const e = await game.getEntry(id, s.address);
    return Number(await fhevm.userDecryptEuint(FhevmType.euint8, e.points, gameAddr, s));
  }

  async function myPayout(id: bigint, s: HardhatEthersSigner) {
    const e = await game.getEntry(id, s.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, e.payout, gameAddr, s);
  }

  describe("Wheel maths", function () {
    let harness: WheelHarness;
    let harnessAddr: string;

    beforeEach(async function () {
      harness = (await (await ethers.getContractFactory("WheelHarness")).deploy()) as unknown as WheelHarness;
      harnessAddr = await harness.getAddress();
    });

    it("scores every pick against every ball position exactly (10 x 10, on ciphertexts)", async function () {
      const alice = signers[1];
      for (let target = 1; target <= 10; target++) {
        const e = await fhevm.createEncryptedInput(harnessAddr, alice.address).add8(target).encrypt();
        await (await harness.connect(alice).scoreAll(e.handles[0], e.inputProof)).wait();
        const handles = await harness.points();
        const got: number[] = [];
        for (const h of handles)
          got.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, harnessAddr, alice)));
        const want = Array.from({ length: 10 }, (_, i) => wheelPoints(i + 1, target));
        expect(got, `ball on ${target}`).to.deep.eq(want);
        // Every ball position gives the same spread of points: no slot has an edge.
        expect([...got].sort()).to.deep.eq([0, 0, 0, 0, 0, 1, 1, 2, 2, 4]);
      }
    });

    for (const bots of [false, true]) {
      it(`draws random ${bots ? "bot picks" : "ball slots"} in 1..10`, async function () {
        const alice = signers[1];
        const seen = new Set<number>();
        for (let round = 0; round < 2; round++) {
          await (await harness.connect(alice).draw(20, bots)).wait();
          for (const h of await harness.draws()) {
            const v = Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, harnessAddr, alice));
            expect(v).to.be.within(1, 10);
            seen.add(v);
          }
        }
        expect(seen.size).to.be.greaterThan(5);
      });
    }

    it("maps two randoms to a bot pick exactly: about 2% favourite (3 or 7), otherwise the ball's uniform slot", async function () {
      const alice = signers[1];
      expect(await harness.BOT_FAVOURITE_CUT()).to.eq(BigInt(BOT_FAVOURITE_CUT));
      expect(await harness.BOT_FAVOURITE_EVEN()).to.eq(3n);
      expect(await harness.BOT_FAVOURITE_ODD()).to.eq(7n);

      // r1 values at the edges of the uniform slots (6553 -> 1, 6554 -> 2, ...), and r2 at the edges of the cut.
      const r1s = [0, 6553, 6554, 13107, 13108, 19660, 19661, 32767, 32768, 58982, 58983, 65535];
      const r2s = [0, 1, 2, 3, 1310, 1311, 1312, 1313, 40000, 65534, 65535];
      expect(r1s.map(uniformSlot)).to.deep.eq([1, 1, 2, 2, 3, 3, 4, 5, 6, 9, 10, 10]);
      for (const r2 of r2s) {
        await (await harness.connect(alice).botPicksFrom(r1s, Array(r1s.length).fill(r2))).wait();
        const handles = await harness.draws();
        const got: number[] = [];
        for (const h of handles)
          got.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, harnessAddr, alice)));
        const want = r1s.map((r1) => botPick(r1, r2));
        expect(got, `r2 = ${r2}`).to.deep.eq(want);
        if (r2 < BOT_FAVOURITE_CUT) expect(want).to.deep.eq(Array(r1s.length).fill(r2 % 2 === 0 ? 3 : 7));
        else expect(want).to.deep.eq(r1s.map(uniformSlot));
      }

      // Exact chances of a bot pick from the reference mapping: 3 and 7 about 10.8%, every other slot about 9.8%.
      const uniformCount = Array(11).fill(0);
      for (let r = 0; r < 65536; r++) uniformCount[uniformSlot(r)]++;
      for (let s = 1; s <= 10; s++) {
        const favourite = s === 3 || s === 7 ? (BOT_FAVOURITE_CUT / 2) * 65536 : 0;
        const p = ((65536 - BOT_FAVOURITE_CUT) * uniformCount[s] + favourite) / 2 ** 32;
        expect(Math.abs(p - (favourite ? 0.108 : 0.098)), `slot ${s}`).to.be.below(0.00002);
      }
    });

    it("draws the ball with the uniform mapping and bot picks with the bot mapping", async function () {
      const alice = signers[1];
      // [ball random, bot r1, bot r2] -> [ball, bot pick]. With r2 below the cut the bot leans to 3 or 7 while the
      // ball keeps the uniform slot of its own random, so a ball drawn with the bot code would fail here.
      const cases: [number, number, number, number, number][] = [
        [0, 0, 0, 1, 3],
        [30000, 30000, 1311, uniformSlot(30000), 7],
        [65535, 65535, 65535, 10, 10],
        [13108, 40000, 1312, 3, uniformSlot(40000)],
      ];
      for (const [b, r1, r2, wantBall, wantBot] of cases) {
        await (await harness.fixRandoms(true, b, r1, r2)).wait();
        const got: number[] = [];
        for (const bots of [false, true]) {
          await (await harness.connect(alice).draw(1, bots)).wait();
          const [h] = await harness.draws();
          got.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, harnessAddr, alice)));
        }
        expect(got, `randoms ${b}, ${r1}, ${r2}`).to.deep.eq([wantBall, wantBot]);
        expect(wantBot).to.eq(botPick(r1, r2));
      }
      await (await harness.fixRandoms(false, 0, 0, 0)).wait();
    });

    it("draws a bot pick from two separate randoms", async function () {
      const alice = signers[1];
      await (await harness.connect(alice).botRandoms()).wait();
      const [h1, h2] = await harness.randoms();
      // Two separate FHE.randEuint16() calls give two different ciphertexts (one random used twice would not).
      expect(h1).to.not.eq(h2);
      for (const h of [h1, h2])
        expect(Number(await fhevm.userDecryptEuint(FhevmType.euint16, h, harnessAddr, alice))).to.be.within(0, 65535);
    });
  });

  describe("Chip", function () {
    it("faucet mints an encrypted balance and enforces the cooldown", async function () {
      const alice = signers[1];
      await (await chip.connect(alice).faucet()).wait();
      expect(await balanceOf(alice)).to.eq(FAUCET);
      await expect(chip.connect(alice).faucet()).to.be.revertedWithCustomError(chip, "FaucetCooldown");
      await time.increase(3601);
      await (await chip.connect(alice).faucet()).wait();
      expect(await balanceOf(alice)).to.eq(2n * FAUCET);
    });

    it("faucet also authorizes the game as operator (one-click onboarding)", async function () {
      const alice = signers[1];
      expect(await chip.isOperator(alice.address, gameAddr)).to.eq(false);
      await (await chip.connect(alice).faucet()).wait();
      expect(await chip.isOperator(alice.address, gameAddr)).to.eq(true);
      const e = await encPick(alice, 3);
      await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      expect(await balanceOf(alice)).to.eq(FAUCET - FEE);
    });

    it("both contracts carry the required disclaimer onchain", async function () {
      const required = "This project is not audited, endorsed or operated by Zama. Use at your own risk.";
      const exact =
        "Outguess is an independent community project, not affiliated with Zama. " +
        "This project is not audited, endorsed or operated by Zama. Use at your own risk.";
      expect(exact).to.contain(required);
      // The frontend compares against this exact text (ONCHAIN_DISCLAIMER in frontend/src/lib/config.ts).
      expect(await game.DISCLAIMER()).to.eq(exact);
      expect(await chip.DISCLAIMER()).to.eq(exact);
    });

    it("the owner can set the minter only once", async function () {
      await expect(chip.setMinter(deployer.address)).to.be.revertedWithCustomError(chip, "MinterAlreadySet");
    });

    it("only the game can mint", async function () {
      await expect(chip.connect(signers[1]).mint(signers[1].address, 1)).to.be.revertedWithCustomError(
        chip,
        "NotMinter",
      );
    });
  });

  describe("Admin", function () {
    it("bounds the live round length and keeps it owner-only", async function () {
      await expect(game.setLiveDuration(0)).to.be.revertedWithCustomError(game, "InvalidDuration");
      await expect(game.setLiveDuration(2 * 60 * 60)).to.be.revertedWithCustomError(game, "InvalidDuration");
      await expect(game.connect(signers[1]).setLiveDuration(120)).to.be.revertedWithCustomError(
        game,
        "OwnableUnauthorizedAccount",
      );
      await (await game.setLiveDuration(120)).wait();
      expect(await game.liveDuration()).to.eq(120n);
    });
  });

  describe("Solo vs bots", function () {
    it("plays in one tx, reveals only the ball and the total points, pays an encrypted share", async function () {
      const alice = signers[1];
      await fund(alice);
      const e = await encPick(alice, 7);
      const rc = await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      console.log(`      playSolo gas: ${rc!.gasUsed} ${hcu(rc!)}`);
      const id = await game.roundCount();
      let r = await game.getRound(id);
      expect(r.status).to.eq(2); // Revealing
      expect(r.solo).to.eq(true);
      expect(r.humans).to.eq(1);
      expect(r.bots).to.eq(6);
      expect(r.pot).to.eq(FEE * 7n);
      expect((await game.revealHandles(id)).length).to.eq(2);

      r = await settle(id);
      expect(r.status).to.eq(3);
      const target = Number(r.clearTarget);
      expect(target).to.be.within(1, 10);
      const pts = await myPoints(id, alice);
      expect(pts).to.eq(wheelPoints(7, target));
      expect(Number(r.clearPoints)).to.be.at.least(pts);

      await (await game.connect(alice).claim(id)).wait();
      const payout = await myPayout(id, alice);
      if (r.refund) {
        expect(payout).to.eq(FEE);
      } else {
        const pointValue = (FEE * 7n) / r.clearPoints;
        expect(r.pointValue).to.eq(pointValue);
        expect(payout).to.eq(pointValue * BigInt(pts));
      }
      expect(await balanceOf(alice)).to.eq(FAUCET - FEE + payout);
      console.log(`      ball=${target} totalPoints=${r.clearPoints} alicePick=7 points=${pts} payout=${payout}`);
    });

    it("lists the rounds a player still has to claim", async function () {
      const alice = signers[1];
      await fund(alice);
      for (const v of [3, 4]) {
        const e = await encPick(alice, v);
        await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      }
      expect(await game.unclaimedRounds(alice.address)).to.deep.eq([1n, 2n]);
      await settle(1n);
      await (await game.connect(alice).claim(1n)).wait();
      expect(await game.unclaimedRounds(alice.address)).to.deep.eq([2n]);
      expect(await game.unclaimedRounds(signers[2].address)).to.deep.eq([]);
    });

    it("cannot claim twice and non-players cannot claim", async function () {
      const alice = signers[1];
      await fund(alice);
      const e = await encPick(alice, 2);
      await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      const id = await game.roundCount();
      await expect(game.connect(alice).claim(id)).to.be.revertedWithCustomError(game, "NotSettled");
      await settle(id);
      await (await game.connect(alice).claim(id)).wait();
      await expect(game.connect(alice).claim(id)).to.be.revertedWithCustomError(game, "AlreadyClaimed");
      await expect(game.connect(signers[2]).claim(id)).to.be.revertedWithCustomError(game, "NotAPlayer");
    });

    it("settleAndClaim finalizes and claims in one tx, and still works after someone else finalized", async function () {
      const alice = signers[1];
      const bob = signers[2];
      await fund(alice);
      await fund(bob);
      const e = await encPick(alice, 5);
      await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      const id = await game.roundCount();
      const res = await fhevm.publicDecrypt([...(await game.revealHandles(id))]);
      await (await game.connect(alice).settleAndClaim(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
      expect((await game.getRound(id)).status).to.eq(3);
      expect((await game.getEntry(id, alice.address)).claimed).to.eq(true);
      await expect(game.finalize(id, res.abiEncodedClearValues, res.decryptionProof)).to.be.revertedWithCustomError(
        game,
        "NotRevealing",
      );

      // Live round: bob finalizes for everyone, alice then settles with an empty proof.
      await joinLive(alice, 4);
      await joinLive(bob, 6);
      const live = await closeLive();
      const res2 = await fhevm.publicDecrypt([...(await game.revealHandles(live))]);
      await (await game.connect(bob).settleAndClaim(live, res2.abiEncodedClearValues, res2.decryptionProof)).wait();
      await (await game.connect(alice).settleAndClaim(live, "0x", "0x")).wait();
      expect((await game.getEntry(live, alice.address)).claimed).to.eq(true);
    });

    it("rejects a forged result", async function () {
      const alice = signers[1];
      await fund(alice);
      const e = await encPick(alice, 1);
      await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      const id = await game.roundCount();
      const res = await fhevm.publicDecrypt([...(await game.revealHandles(id))]);
      const [target, total] = ethers.AbiCoder.defaultAbiCoder().decode(
        ["uint256", "uint256"],
        res.abiEncodedClearValues,
      );
      const forged = ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [(target % 10n) + 1n, total]);

      // The KMS verifier the game is wired to recovers a signer from the proof over the forged values. That signer
      // is not a KMS signer, so the verifier reverts with KMSInvalidSigner(recovered).
      const { KMSVerifierAddress } = await fhevm.getCoprocessorConfig(gameAddr);
      const kms = await ethers.getContractAt(
        ["error KMSInvalidSigner(address invalidSigner)", "function getKmsSigners() view returns (address[])"],
        KMSVerifierAddress,
      );
      const kmsSigners = ((await kms.getKmsSigners()) as string[]).map((a) => a.toLowerCase());
      expect(kmsSigners.length).to.be.greaterThan(0);
      await expect(game.finalize(id, forged, res.decryptionProof))
        .to.be.revertedWithCustomError(kms, "KMSInvalidSigner")
        .withArgs((signer: string) => !kmsSigners.includes(signer.toLowerCase()));
      expect((await game.getRound(id)).status).to.eq(2); // still Revealing

      // Positive control: the real values with the same proof are accepted and stored as they are.
      await (await game.finalize(id, res.abiEncodedClearValues, res.decryptionProof)).wait();
      const round = await game.getRound(id);
      expect(round.status).to.eq(3); // Settled
      expect(round.clearTarget).to.eq(target);
      expect(round.clearPoints).to.eq(total);
    });

    it("clamps out-of-range picks onto the wheel", async function () {
      const alice = signers[1];
      const bob = signers[2];
      await fund(alice);
      await fund(bob);
      for (const [s, v, want] of [
        [alice, 0, 1n],
        [bob, 250, 10n],
      ] as const) {
        const e = await encPick(s, v);
        await (await game.connect(s).playSolo(e.handles[0], e.inputProof)).wait();
        const entry = await game.getEntry(await game.roundCount(), s.address);
        expect(await fhevm.userDecryptEuint(FhevmType.euint8, entry.pick, gameAddr, s)).to.eq(want);
      }
    });

    it("rejects an input without a proof (no reuse of other handles as a pick)", async function () {
      const alice = signers[1];
      await fund(alice);
      // Alice holds ACL rights on her euint64 balance handle: it must not be accepted as a pick.
      const balHandle = await chip.confidentialBalanceOf(alice.address);
      await expect(game.connect(alice).joinLive(balHandle, "0x")).to.be.revertedWithCustomError(game, "EmptyProof");
      await expect(game.connect(alice).playSolo(balHandle, "0x")).to.be.revertedWithCustomError(game, "EmptyProof");
    });
  });

  describe("Live rounds", function () {
    it("splits the pot in proportion to points, computed on encrypted picks", async function () {
      const picks = [1, 2, 3, 4, 5, 6, 7];
      const players = signers.slice(1, 8);
      for (const p of players) await fund(p);
      for (let i = 0; i < 7; i++) await joinLive(players[i], picks[i]);
      const id = await closeLive();
      const r = await settle(id);
      // Even a full crowd of humans gets 3 house bots, so the public total always carries unknown noise.
      expect(r.bots).to.eq(3);
      expect(r.pot).to.eq(FEE * 10n);
      const target = Number(r.clearTarget);
      const want = picks.map((p) => wheelPoints(p, target));
      const humanTotal = want.reduce((a, b) => a + b, 0);
      const total = Number(r.clearPoints);
      expect(total - humanTotal).to.be.within(0, 12); // the bots' points
      for (let i = 0; i < 7; i++) expect(await myPoints(id, players[i])).to.eq(want[i]);

      let paid = 0n;
      for (let i = 0; i < 7; i++) {
        await (await game.connect(players[i]).claim(id)).wait();
        const payout = await myPayout(id, players[i]);
        if (r.refund) expect(payout).to.eq(FEE);
        else expect(payout).to.eq(((FEE * 10n) / BigInt(total)) * BigInt(want[i]));
        expect(await balanceOf(players[i])).to.eq(FAUCET - FEE + payout);
        paid += payout;
      }
      expect(paid <= FEE * 10n).to.eq(true);
      console.log(`      ball=${target} human points=${want.join(",")} total incl. bots=${total}`);
    });

    it("pays exact shares: a bullseye gets the most, not the whole pot while others score (scripted ball)", async function () {
      // Bots draw 2, 4, 6 (green, they score 0 against a red ball), then the ball lands on 3.
      await useRigged([2, 4, 6, 3]);
      const picks = [3, 5, 1, 9, 7, 8, 10]; // 9 is four slots from 3 around the wheel; 8 and 10 are green
      const players = signers.slice(1, 8);
      for (const p of players) await fund(p);
      for (let i = 0; i < 7; i++) await joinLive(players[i], picks[i]);
      const id = await closeLive();
      const r = await settle(id);
      const want = picks.map((p) => wheelPoints(p, 3));
      expect(want).to.deep.eq([4, 2, 2, 1, 1, 0, 0]);
      expect(Number(r.clearTarget)).to.eq(3);
      expect(Number(r.clearPoints)).to.eq(10);
      const point = (FEE * 10n) / 10n; // 100 cCHIP pot / 10 points
      expect(r.pointValue).to.eq(point);
      for (let i = 0; i < 7; i++) {
        await (await game.connect(players[i]).claim(id)).wait();
        expect(await myPayout(id, players[i])).to.eq(point * BigInt(want[i]));
      }
      // The bullseye takes 40 of the 100 pot: the biggest share, not everything.
      expect(await myPayout(id, players[0])).to.eq(40_000_000n);
    });

    it("fills a thin live round with bots after the deadline and opens a fresh round next", async function () {
      const alice = signers[1];
      const bob = signers[2];
      await fund(alice);
      await fund(bob);
      await joinLive(alice, 3);
      await joinLive(bob, 8);
      const id = await game.liveRound();
      expect((await game.getRound(id)).humans).to.eq(2);
      await expect(game.close(id)).to.be.revertedWithCustomError(game, "RoundStillRunning");
      await time.increase(301);
      await (await game.close(id)).wait();
      expect(await game.liveRound()).to.eq(0);
      const r = await settle(id);
      expect(r.humans).to.eq(2);
      expect(r.bots).to.eq(5);
      await joinLive(alice, 9);
      expect(await game.liveRound()).to.eq(id + 1n);
    });

    it("rejects joining an expired live round", async function () {
      const alice = signers[1];
      const bob = signers[2];
      await fund(alice);
      await fund(bob);
      await joinLive(alice, 3);
      await time.increase(301);
      const e = await encPick(bob, 4);
      await expect(game.connect(bob).joinLive(e.handles[0], e.inputProof)).to.be.revertedWithCustomError(
        game,
        "RoundExpired",
      );
    });

    it("refunds every paid stake when nobody picks the ball's colour", async function () {
      // Every human and every bot is on red; the ball lands on green.
      await useRigged([1, 3, 5, 8]);
      const players = signers.slice(1, 8);
      for (const p of players) await fund(p);
      for (const p of players) await joinLive(p, 7);
      const id = await closeLive();
      const r = await settle(id);
      expect(r.clearTarget).to.eq(8);
      expect(r.clearPoints).to.eq(0);
      expect(r.refund).to.eq(true);
      const before = await balanceOf(players[0]);
      await (await game.connect(players[0]).claim(id)).wait();
      expect(await myPayout(id, players[0])).to.eq(FEE);
      expect(await balanceOf(players[0])).to.eq(before + FEE);
    });

    it("an unfunded entry scores nothing, is never paid and does not dilute others", async function () {
      const players = signers.slice(1, 8);
      for (const p of players.slice(0, 6)) await fund(p);
      const broke = players[6];
      await (await chip.connect(broke).setOperator(gameAddr, (await time.latest()) + 86400)).wait();
      const picks = [1, 2, 3, 4, 5, 6, 7];
      for (let i = 0; i < 7; i++) await joinLive(players[i], picks[i]);
      const id = await closeLive();
      const r = await settle(id);
      const target = Number(r.clearTarget);
      const total = Number(r.clearPoints);
      expect(await myPoints(id, broke)).to.eq(0);
      await (await game.connect(broke).claim(id)).wait();
      expect(await myPayout(id, broke)).to.eq(0n);
      expect(await balanceOf(broke)).to.eq(0n);
      // Funded players are paid from the 9 stakes that arrived (6 humans + 3 bots), not the nominal 10.
      if (total > 0) {
        await (await game.connect(players[0]).claim(id)).wait();
        expect(await myPayout(id, players[0])).to.eq(
          ((FEE * 9n) / BigInt(total)) * BigInt(wheelPoints(picks[0], target)),
        );
      }
    });

    it("unfunded sybils can never make the game pay out chips that did not arrive", async function () {
      const players = signers.slice(1, 8);
      const funded = players[6];
      await fund(funded);
      for (const p of players.slice(0, 6)) {
        await (await chip.connect(p).setOperator(gameAddr, (await time.latest()) + 86400)).wait();
        await joinLive(p, 4);
      }
      await joinLive(funded, 5);
      const id = await closeLive();
      const r = await settle(id);
      // 3 bots still join, so the public total is never just the victim's points.
      expect(r.bots).to.eq(3);
      await (await game.connect(funded).claim(id)).wait();
      // Only the funded stake and the 3 bot stakes arrived, so that is the most the round can pay.
      expect((await myPayout(id, funded)) <= FEE * 4n).to.eq(true);
    });

    it("closes itself at 13 humans (+3 bots = 16 entries) within FHE limits", async function () {
      const players = signers.slice(1, 14);
      for (const p of players) await fund(p);
      for (let i = 0; i < 12; i++) await joinLive(players[i], (i % 10) + 1);
      // The 13th join closes the round automatically.
      const e = await encPick(players[12], 10);
      const rc = await (await game.connect(players[12]).joinLive(e.handles[0], e.inputProof)).wait();
      console.log(`      auto-close with 13 humans + 3 bots gas: ${rc!.gasUsed} ${hcu(rc!)}`);
      const id = await game.roundCount();
      expect(await game.liveRound()).to.eq(0);
      const r = await settle(id);
      expect(r.humans).to.eq(13);
      expect(r.bots).to.eq(3);
      const picks = [...Array.from({ length: 12 }, (_, i) => (i % 10) + 1), 10];
      const humanTotal = picks.reduce((a, p) => a + wheelPoints(p, Number(r.clearTarget)), 0);
      expect(Number(r.clearPoints) - humanTotal).to.be.within(0, 12); // plus the 3 bots' points
    });
  });

  describe("Privacy", function () {
    /** Asserts that `user` is refused (by the ACL, not for some other reason) when user-decrypting `handle`. */
    async function expectNoUserDecrypt(
      type: FhevmType.euint8 | FhevmType.euint64,
      handle: string,
      user: HardhatEthersSigner,
      what: string,
    ) {
      expect(handle, `${what}: handle must be set`).to.not.eq(ethers.ZeroHash);
      let err: unknown;
      try {
        await fhevm.userDecryptEuint(type, handle, gameAddr, user);
      } catch (e) {
        err = e;
      }
      expect(err, `${user.address} must not decrypt ${what}`).to.not.eq(undefined);
      // Match the user refusal only: the mock also says "dapp contract ... is not authorized to user decrypt".
      expect(String((err as Error).message ?? err)).to.match(
        new RegExp(`User ${user.address} is not authorized to user decrypt`, "i"),
      );
    }

    /** Asserts that `handle` cannot be publicly decrypted. */
    async function expectNoPublicDecrypt(handle: string, what: string) {
      let err: unknown;
      try {
        await fhevm.publicDecrypt([handle]);
      } catch (e) {
        err = e;
      }
      expect(err, `${what} must not be publicly decryptable`).to.not.eq(undefined);
      expect(String((err as Error).message ?? err)).to.match(/not allowed for public decryption/);
    }

    it("only the player can decrypt their pick, points and payout; only the ball and the total are public", async function () {
      const alice = signers[1];
      const bob = signers[2];
      const owner = deployer; // owns both contracts
      expect(await game.owner()).to.eq(owner.address);
      await fund(alice);
      const e = await encPick(alice, 6);
      await (await game.connect(alice).playSolo(e.handles[0], e.inputProof)).wait();
      const id = await game.roundCount();
      const r = await settle(id);
      await (await game.connect(alice).claim(id)).wait();
      const entry = await game.getEntry(id, alice.address);
      expect(entry.claimed).to.eq(true);

      const mine = [
        { type: FhevmType.euint8, handle: entry.pick, what: "alice's pick" },
        { type: FhevmType.euint8, handle: entry.points, what: "alice's points" },
        { type: FhevmType.euint64, handle: entry.payout, what: "alice's payout" },
      ] as const;

      // Neither another player nor the owner can user-decrypt any of alice's values, and none of them is public.
      for (const m of mine) {
        for (const s of [bob, owner]) await expectNoUserDecrypt(m.type, m.handle, s, m.what);
        await expectNoPublicDecrypt(m.handle, m.what);
      }

      // Alice herself can decrypt all three.
      const pts = wheelPoints(6, Number(r.clearTarget));
      expect(await fhevm.userDecryptEuint(FhevmType.euint8, entry.pick, gameAddr, alice)).to.eq(6n);
      expect(await fhevm.userDecryptEuint(FhevmType.euint8, entry.points, gameAddr, alice)).to.eq(BigInt(pts));
      const payout = await fhevm.userDecryptEuint(FhevmType.euint64, entry.payout, gameAddr, alice);
      expect(payout).to.eq(r.refund ? FEE : ((FEE * 7n) / r.clearPoints) * BigInt(pts));

      // Bot picks: the contract keeps them to compute with, but nobody can decrypt them, not even the owner.
      const [players, picks] = await game.entryPickHandles(id);
      expect(picks.length).to.eq(7);
      expect(players[0]).to.eq(alice.address);
      expect(picks[0]).to.eq(entry.pick);
      const botPicks = picks.filter((_, i) => players[i] === ethers.ZeroAddress);
      expect(botPicks.length).to.eq(6);
      for (const [i, h] of botPicks.entries()) {
        for (const s of [alice, owner]) await expectNoUserDecrypt(FhevmType.euint8, h, s, `bot ${i}'s pick`);
        await expectNoPublicDecrypt(h, `bot ${i}'s pick`);
      }

      // The aggregate is public.
      await fhevm.publicDecrypt([...(await game.revealHandles(id))]);
    });

    it("in a live round with 2 players, each can decrypt only their own pick", async function () {
      const alice = signers[1];
      const bob = signers[2];
      await fund(alice);
      await fund(bob);
      await joinLive(alice, 3);
      await joinLive(bob, 8);
      const id = await game.liveRound();
      const a = await game.getEntry(id, alice.address);
      const b = await game.getEntry(id, bob.address);

      // While the round is open (when it matters most) and after it closed.
      for (const phase of ["open", "closed"]) {
        if (phase === "closed") await closeLive();
        expect(await fhevm.userDecryptEuint(FhevmType.euint8, a.pick, gameAddr, alice)).to.eq(3n);
        expect(await fhevm.userDecryptEuint(FhevmType.euint8, b.pick, gameAddr, bob)).to.eq(8n);
        await expectNoUserDecrypt(FhevmType.euint8, a.pick, bob, `alice's pick (${phase})`);
        await expectNoUserDecrypt(FhevmType.euint8, b.pick, alice, `bob's pick (${phase})`);
        for (const h of [a.pick, b.pick]) {
          await expectNoUserDecrypt(FhevmType.euint8, h, deployer, `a pick, by the owner (${phase})`);
          await expectNoPublicDecrypt(h, `a pick (${phase})`);
        }
      }
      expect((await game.getRound(id)).bots).to.eq(5);
    });
  });
});
