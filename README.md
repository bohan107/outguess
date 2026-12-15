# Outguess

**Red or green? Pick a slot. The encrypted ball decides.** A wheel of 10 slots, a ball nobody can see or rig, and a pot
split by how close you get, built with Zama's open-source FHEVM and deployed on Sepolia.

> **Unofficial, independent project.** Outguess is a community-built game and is not affiliated with Zama. It is not an
> official Zama product.
>
> **This project is not audited, endorsed or operated by Zama. Use at your own risk.**
>
> Sepolia testnet only. cCHIP is free play money with no monetary value. See [Disclaimer](#disclaimer).

- **Play:** <https://outguess.games/> (Sepolia, needs a browser wallet)
- **Contracts (Sepolia):**
  - Outguess
    [`0x72f06560072c2B93a70b3019F7cDA770b8fE705B`](https://eth-sepolia.blockscout.com/address/0x72f06560072c2B93a70b3019F7cDA770b8fE705B?tab=contract)
  - cCHIP (ERC-7984)
    [`0xd8D79a205210482B047b8bE8cED83c12681A421C`](https://eth-sepolia.blockscout.com/address/0xd8D79a205210482B047b8bE8cED83c12681A421C?tab=contract)
  - Source verified on [Sourcify](https://repo.sourcify.dev/11155111/0x72f06560072c2B93a70b3019F7cDA770b8fE705B), shown
    on Blockscout. Transactions are also on
    [Etherscan](https://sepolia.etherscan.io/address/0x72f06560072c2B93a70b3019F7cDA770b8fE705B).
- An independent entry to the Zama Developer Program, Mainnet Season 5: Confidential Gaming

## Play in one minute

Live rounds are the heart of the game. On a transparent chain the last player to join would see every pick and take the
slot that pays the most. Here every pick is encrypted, so nobody can. A solo round against 6 house bots is the quick way
to try it.

### Try a solo round

1. Install a browser wallet (MetaMask or similar) and switch it to **Sepolia**. Get a little Sepolia ETH for gas from a
   faucet, for example
   [Google Cloud's Sepolia faucet](https://cloud.google.com/application/web3/faucet/ethereum/sepolia) or
   [Alchemy's](https://www.alchemy.com/faucets/ethereum-sepolia).
2. Open the demo, click **Connect wallet**, then click a slot on the wheel. Odd slots are red, even slots are green.
3. Click **Play**. Your first round asks your wallet for:
   1. the **faucet transaction**: 100 free cCHIP (you can claim again every hour), and it lets the game take your 10
      cCHIP stake;
   2. the **Play transaction** (`playSolo`): your encrypted pick goes in, 6 bots join, the ball drops and every pick is
      scored, all in one transaction;
   3. the **settle-and-claim transaction** (`settleAndClaim`), sent once the KMS has revealed the ball and the total
      points;
   4. one free **signature**, so your browser can decrypt your own pick, points, payout and cCHIP balance. It is reused
      for about 30 days (you sign it earlier if you click **reveal** next to your balance first).

   After that, a solo round is two transactions: Play and settle-and-claim.

4. Watch the ball land, then read your points and payout. Only you can decrypt them.

### Play a live round

1. Pick a slot and click **Start a live round**, or **Join live round** if one is open. That is one transaction (plus
   the faucet transaction the first time). Your pick is now locked in as a ciphertext.
2. Share the link. The round stays open for 5 minutes, or until 13 players have joined: the 13th join closes it in the
   same transaction.
3. When the timer ends, a player who joined clicks **Close & reveal** (anyone else sees **Close round #N**, which only
   closes the round). At least 3 bots join (up to a crowd of 7), the encrypted ball drops and every pick is scored. The
   KMS then reveals only the ball and the total points, and the app sends your claim in the same flow.
4. The other players claim under **Your rounds**: **Reveal & claim**, or **Claim to see your result** if someone already
   revealed the ball (**Claim your refund** if nobody picked the ball's colour). If you clicked **Close & reveal**, your
   claim is already done. Claim even if you lost: when everyone claims, nobody can tell winners from losers.

## The game

1. Everyone stakes 10 cCHIP and secretly picks a slot on a wheel numbered 1 to 10. **Odd slots are RED, even slots are
   GREEN**, and 10 sits next to 1.
2. When the round closes, the contract drops a ball on a random slot. The ball is drawn with onchain FHE randomness and
   stays encrypted while every pick is scored.
3. **Wrong colour: 0 points.** Right colour: **4 points** on the ball, **2 points** two slots away, **1 point** four
   slots away.
4. **The pot is split in proportion to points.** A bullseye gets the biggest share, but never takes everything while
   someone else scored. If nobody picked the ball's colour, every stake is refunded.

Example: you and 6 bots, a pot of 70. The ball lands on **3** (RED). A bot on 3 scores 4, you on 5 score 2, a bot on 1
scores 2, a bot on 9 scores 1 (four slots away around the wheel), and the three bots on even slots score 0. Total 9
points, so one point is worth 70 / 9 ≈ 7.78: the bullseye takes 31.1, you take 15.6.

**Solo:** play any time against 6 house bots, which lean a little toward 3 and 7 (see [Why a wheel](#why-a-wheel)).
**Live:** a 5-minute round anyone can join (up to 13 people), everyone sharing one pot. With real people, picking the
colour and the slots others avoid pays more, and nobody can see what anyone picked.

### Why a wheel

On a straight line from 1 to 10 the middle numbers are closer to everything, so everyone would pick 5 or 6. On a wheel
every slot has exactly the same distances to every other slot (one at 0, two at 2, two at 4 of each colour), and the
ball is equally likely to land on any slot, so no slot is luckier for the ball. The test suite checks all 100 pick/ball
combinations on ciphertexts.

What makes a pick better or worse is the crowd: the pot is split by points, so you keep more when fewer others score
near the ball. In live rounds the crowd is other people, and outguessing them is the real game. In solo rounds the crowd
is 6 house bots, and they lean a little toward 3 and 7: **10.8% each, 9.8% for every other slot**. Each bot draws two
random 16-bit numbers, `r1` and `r2`. If `r2 < BOT_FAVOURITE_CUT` (1312 of 65536, about 2%), the bot picks a favourite:
`BOT_FAVOURITE_EVEN` = 3 when `r2` is even, `BOT_FAVOURITE_ODD` = 7 when it is odd. Otherwise it picks a uniform slot
from `r1`, exactly like the ball. Both favourites are RED, so in solo a GREEN pick, away from the bots, shares the pot
with fewer bot points. Computed exactly from these rules, a GREEN pick gets back about 10.2 cCHIP per 10 staked on
average, a RED pick about 9.8. The lean is public in the verified contract code
([`WheelScoring.sol`](contracts/WheelScoring.sol)); the bot picks themselves stay encrypted and are never revealed. The
bots in live rounds (at least 3) have the same lean.

## Why this needs FHE

| Without FHE                                                                                                                  | With Zama FHE                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Picks are public: late players copy the crowd or dodge it.                                                                   | Picks are encrypted in the browser (ZK input proof) and stay encrypted forever.                                                                                                                                                                   |
| Onchain randomness (`prevrandao`, block hashes) can be predicted or biased, and a losing transaction can simply be reverted. | The ball is drawn **encrypted** (`FHE.randEuint16`) inside the closing transaction. Nobody, the deployer included, knows where it landed until the closing transaction is final, so there is nothing to revert on.                                |
| Commit-reveal needs two transactions per player, and the last revealer can walk away after seeing the outcome.               | One transaction to play. The contract scores every pick against the encrypted ball without decrypting anything.                                                                                                                                   |
| Payouts show who won.                                                                                                        | Every claim sends an encrypted ERC-7984 amount (a share, or 0). When every player claims, winners and losers look the same onchain. The app's Play, **Close & reveal** and **Reveal & claim** flows send your claim before they show your result. |
| A VRF oracle can make the ball fair, but every pick and every payout is still public.                                        | Picks, the ball and payouts are all ciphertexts, so the crowd cannot be dodged, the ball cannot be front-run, and wins stay private.                                                                                                              |

## What stays encrypted

| Value                      | Encrypted?                                                                                                       | Who can decrypt                                                                            | When                                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| A player's pick            | Yes, always                                                                                                      | That player only (`FHE.allow(pick, player)`)                                               | Any time after joining                                                                                         |
| Bot picks (and bot points) | Yes, always                                                                                                      | Nobody, the deployer included (only `FHE.allowThis`)                                       | Never                                                                                                          |
| The ball (target)          | Drawn encrypted, then made public                                                                                | Nobody before the close, everyone after it (`FHE.makePubliclyDecryptable`)                 | Drawn and made public in the close transaction. Stored in clear (`clearTarget`) once the KMS proof is checked. |
| The crowd's total points   | Computed encrypted, then made public                                                                             | Nobody before the close, everyone after it (`FHE.makePubliclyDecryptable`)                 | Same as the ball. Stored in clear as `clearPoints`.                                                            |
| A player's points          | Yes, always                                                                                                      | That player only (`FHE.allow(points, player)`)                                             | After the round closes                                                                                         |
| A player's payout          | Yes, always                                                                                                      | That player only (`FHE.allow(payout, player)`)                                             | After the player claims                                                                                        |
| cCHIP balances             | Yes, always (ERC-7984)                                                                                           | The holder only                                                                            | Any time                                                                                                       |
| The pot                    | Partly. The nominal pot (10 cCHIP × seats) is public. The stakes that actually arrived (`paidPot`) are encrypted | Nobody can decrypt `paidPot` or the value of one point paid from it (only `FHE.allowThis`) | Never: payouts are computed from it on ciphertexts                                                             |

`FHE.allowThis` lets the game contract compute on a value. It does not let anyone decrypt it: user decryption needs an
account on the ACL and its signature, and the deployer gets no rights on anyone else's values. The faucet amount (100
cCHIP) and the entry fee (10 cCHIP) are public, so a balance mainly hides what its holder won.

**Only two values are ever publicly decrypted: where the ball landed and the crowd's total points** (needed to split the
pot). They come back from the KMS with signatures that the contract checks onchain (`FHE.checkSignatures`) before it
settles. **Bot picks are never revealed to anyone, by design**, so nobody can add up the picks to check the total by
hand. The total points are trusted through the KMS proof, which ties them to the ciphertext the contract computed, and
through the contract code that computed it (source verified on Sourcify and shown on Blockscout, scoring tested on all
100 pick/ball pairs).

House bots fill every round up to 7 players, and **at least 3 bots sit in every round**, however many humans join. Their
picks use the same FHE randomness (with the small, public lean toward 3 and 7), so nobody knows what they picked either.
That matters for privacy: the public total is the sum of everyone's points, and without bots one person controlling
every other seat (even with unfunded sybil entries) could read a lone player's points straight off the total. With 3
unknown bot scores inside it, they learn only the sum of that player's points and the bots' points. That reveals the
player's points exactly only when the player and all bots scored 0 (about 1 round in 16) or all hit a bullseye;
otherwise it only narrows them statistically.

### Check the ACL yourself (no wallet, zero gas)

Open any round, then click **Verify ACL**. The page calls Zama's live ACL contract on Sepolia (`isAllowedForDecryption`,
`isAllowed`) for every pick handle. Every pick shows **blocked** for public decryption, and every pick the deployer did
not play itself shows **blocked** for the deployer (if the deployer played, its own row says _own pick_, like any
player's). Each pick is readable by its own player only. The ball and the total points are the only publicly decryptable
values. With a wallet connected, **Try to decrypt someone's pick** tries to decrypt another player's pick, first as a
public decryption, then with your own signature. The Zama SDK checks the onchain ACL in your browser (the same ACL the
KMS enforces) and refuses both: the pick is not public, and your address is not on its ACL.

## Fairness: verify a round

- **The ball is drawn onchain.** `FHE.randEuint16` runs inside the transaction that closes the round (`playSolo` for
  solo, `close` or the 13th `joinLive` for live), after every pick is locked in, and gives a slot from 1 to 10 (bias
  below 0.02%). It is born encrypted: nobody, not even the deployer, can see it before that transaction is final, so
  nobody can aim it at a pick or revert a losing play.
- **The reveal is proven.** After the close, the KMS publicly decrypts only the ball and the total points and signs the
  result. `finalize` and `settleAndClaim` pass the values and the proof to `FHE.checkSignatures`, which reverts unless
  they match the round's handles (`revealHandles`). A test changes the ball by one slot and checks that settlement
  reverts on the signature check, and that the real result is accepted.
- **Check it in the app.** Connect your wallet, open a settled round and click **Verify the ball**. The app asks the KMS
  again for the public decryption of the round's two handles and compares it with `clearTarget` and `clearPoints` stored
  onchain. If you played that round and have not claimed yet, the app shows **Claim first, then verify the ball.**
  (except in a refund round, where everyone gets their stake back) instead. The round view also links the round's
  **close tx** and **settle tx** on Blockscout, which has the verified source and decodes the `RoundClosed` and
  `RoundSettled` events.
- **Check who can read the picks.** See [Check the ACL yourself](#check-the-acl-yourself-no-wallet-zero-gas).

## How a round flows

```
Solo (one tx to play, one tx to settle)
  browser: encrypt pick ──► playSolo(pick, proof)
                              ├─ stake 10 cCHIP (ERC-7984 confidentialTransferFrom)
                              ├─ add 6 bots with FHE-random picks (a small lean to 3 and 7)
                              ├─ drop an encrypted ball (FHE.randEuint16)
                              ├─ score every pick on ciphertexts (lookup table, see below)
                              └─ mark ball + total points publicly decryptable
  browser: Zama SDK public decrypt (KMS signs) ──► settleAndClaim(round, cleartexts, proof)
                              ├─ FHE.checkSignatures
                              └─ encrypted payout: paidPot / totalPoints × points
  browser: user-decrypt own pick, points and payout

Live (anyone can join for 5 minutes, then anyone can close; the 13th join closes it at once)
  joinLive ×N ──► close (bots top up to 7, at least 3; ball drops; scoring) ──► settleAndClaim per player
```

## Contracts

- [`contracts/Outguess.sol`](contracts/Outguess.sol): the game (solo and live rounds, staking, scoring, settlement,
  encrypted payouts).
- [`contracts/WheelScoring.sol`](contracts/WheelScoring.sol): the encrypted wheel maths (points lookup, random slot, bot
  picks with their published lean to 3 and 7).
- [`contracts/Chip.sol`](contracts/Chip.sol): `cCHIP`, a play-money ERC-7984 confidential token (OpenZeppelin
  Confidential Contracts). The faucet gives 100 cCHIP per hour and, for one-click onboarding, authorizes the game as
  operator. The game is the minter so it can stake for house bots.

### Scoring on ciphertexts, cheaply

With `u = pick + (10 − ball)`, the offset of a pick from the ball around the wheel is `u mod 10`. A 64-bit constant
stores the points of every `u` in 3-bit fields, so

```
points = (POINTS_LUT >> 3u) & mask        // mask = 7, or 0 if the stake never arrived
```

`3·pick` is precomputed when the player joins and `3·(10 − ball)` once per round, so scoring one pick at close is a
single encrypted add, shift and AND (about 0.33M HCU instead of about 0.9M for compare-and-select chains). The random
slot is `floor(r · 10 / 2¹⁶) + 1` for a random 16-bit `r` (bias below 0.02%). The ball uses exactly this. A bot pick
uses it too, except that a second random 16-bit number below `BOT_FAVOURITE_CUT` sends the bot to 3 or 7 (see
[Why a wheel](#why-a-wheel)).

### FHE budget

Measured with the FHEVM mock (`computeTransactionHCU`), against Zama's per-transaction limits of 20M HCU and 5M HCU
depth:

| Transaction                                      | HCU         | Depth      |
| ------------------------------------------------ | ----------- | ---------- |
| `playSolo` (join + 6 bots + ball + scoring)      | 9.9M (50%)  | 1.2M (24%) |
| 13th `joinLive` (auto-close: 13 humans + 3 bots) | 11.5M (57%) | 1.3M (26%) |

### Design notes and limits

- ERC-7984 transfers never revert on insufficient balance (they move 0). The contract records whether each stake
  arrived: an unfunded entry scores 0 and is never paid. Payouts come from an encrypted pot of the stakes that actually
  arrived (`paidPot / totalPoints` per point), so unfunded entries can never drain chips held for other rounds.
- Only freshly proven inputs are accepted (an empty input proof reverts), so a player cannot pass another ciphertext
  they hold, of another FHE type, as their pick. Picks are clamped onto the wheel.
- The public `pot` and `pointValue` are nominal (10 cCHIP per seat). They are exact when every stake arrived; the actual
  payout per point is computed on the encrypted pot of stakes that arrived, which stays private. The app only shows a
  payout amount after the player decrypts their own.
- Before staking, the app decrypts the player's balance and uses the faucet when it is below 10 cCHIP, so a stake that
  would score 0 is usually never sent. If the balance cannot be decrypted in time (about 25 seconds: the relayer is
  slow, or the player declines the signature), the app skips the check and plays anyway. The contract stays safe either
  way: the entry scores 0 and is never paid.
- Rounding dust and the bots' winnings stay in the game contract. cCHIP is play money with no value.
- Owner powers are deliberately small: the cCHIP minter can be set only once (to the game), and the live round length is
  bounded to 1–60 minutes. The owner cannot see picks or the ball, and cannot touch stakes.

## Project structure

```
contracts/
  Outguess.sol        the game: rounds, stakes, scoring, settlement, encrypted payouts
  WheelScoring.sol    encrypted wheel maths (points lookup, random slot, bot picks)
  Chip.sol            cCHIP, the play-money ERC-7984 token with its faucet
  test/               test-only contracts (WheelHarness, RiggedOutguess with scripted draws), never deployed
test/Outguess.ts      Hardhat tests on the FHEVM mock
deploy/deploy.ts      deploys Chip and Outguess, then makes the game the cCHIP minter
deployments/sepolia/  addresses, ABIs and the exact compiler input of the live deployment (hardhat-deploy)
scripts/
  e2e-sepolia.mjs     plays two solo rounds (or one live round with --live) end to end on Sepolia with the Zama SDK
  verify-sourcify.mjs publishes the source of the Sepolia deployment on Sourcify
  export-abi.mjs      copies the compiled ABIs into frontend/src/abi (runs after every compile)
tasks/accounts.ts     Hardhat task `npx hardhat accounts`: prints the addresses of the configured accounts
frontend/src/
  App.tsx             the page: wheel, solo and live actions, your rounds
  lib/fhe.ts          Zama SDK: encrypt a pick, user decryption (one signature), public decryption with the KMS proof
  lib/flows.ts        game flows: stake check and faucet, play solo, join live, close, settle and claim, read your result
  lib/chain.ts        contract reads (public RPC) and writes (wallet), switch to Sepolia, readable error messages
  lib/config.ts       contract addresses, read RPC, explorer, disclaimer text
  lib/format.ts       scoring rules (pointsFor, wheel distance, slot colours) and formatting (cCHIP amounts, addresses,
                      countdown)
  components/         Wheel, Stepper (progress of a flow), Result, ChainView (ACL checks, Verify the ball), History
.github/workflows/
  ci.yml              lint, tests and frontend build on every push
```

## Run it

Needs Node 22 or later (the Zama SDK requires it).

```bash
npm install
npm run compile
npm test                 # Hardhat tests on the FHEVM mock, prints gas and HCU usage (see Tests)
```

Frontend:

```bash
cd frontend
npm install
npm run dev              # uses the Sepolia deployment above; set the variables below to point at your own
```

| Variable            | What it sets                                                                                                                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_GAME_ADDRESS` | Optional. The Outguess contract address. Default: the Sepolia deployment above.                                                                                                                                                           |
| `VITE_CHIP_ADDRESS` | Optional. The cCHIP contract address. Default: the Sepolia deployment above.                                                                                                                                                              |
| `VITE_READ_RPC`     | Optional. The Sepolia RPC used for every read (rounds, entries, ACL checks) and offered to the wallet if it does not know Sepolia yet. Default: `https://ethereum-sepolia-rpc.publicnode.com`. Transactions always go through the wallet. |

Hosting: the live demo is GitHub Pages at <https://outguess.games/>, served from the `gh-pages` branch, which holds the
output of `cd frontend && npm run build` (`frontend/dist`) plus the `CNAME` file that names the domain (keep it when you
republish). The build uses relative paths, so the same `dist` works under `/outguess/` and at a domain root. GitHub
Pages cannot send the cross-origin isolation headers that let the FHE WASM use threads, so there the SDK encrypts on one
thread (a little slower, same result). [`frontend/vercel.json`](frontend/vercel.json) sets those headers for a Vercel
deployment, and `npm run dev` / `npm run preview` set them locally.

Deploy to Sepolia:

```bash
npx hardhat vars set MNEMONIC          # deployer with Sepolia ETH
npx hardhat deploy --network sepolia   # add --reset to deploy both contracts again (see below)
npm run verify:sepolia                 # publish the source on Sourcify (no API key needed)
node scripts/e2e-sepolia.mjs           # plays two solo rounds end to end on Sepolia (as account 0, the deployer)
node scripts/e2e-sepolia.mjs --live    # plays one live round with accounts 0 and 1 (see below)
```

`deployments/sepolia` holds the live deployment, so running the deploy again reuses it. cCHIP's minter can be set only
once, so if the game would be deployed again while cCHIP already mints for the old one, the deploy script stops and asks
for `--reset`, which deploys both contracts again.

`node scripts/e2e-sepolia.mjs --live` plays one live round with two players, accounts 0 and 1 of the same mnemonic. Both
join, the script waits for the timer, closes the round, settles and claims for both, and each account decrypts only its
own result.

- Each account needs a little Sepolia ETH for gas. The script works out how much from the current gas price and never
  sends ETH: if an account has too little, it prints that account's address and the amount, and stops. Send it Sepolia
  ETH yourself, then run the script again.
- If account 0 owns the game, the script shortens the live round to 60 seconds for this round, then sets the old length
  back once both players have joined. Otherwise the round runs for the current length (5 minutes by default).

## Tests

`npm test` runs 29 tests on the FHEVM mock and prints gas and HCU usage. They cover:

- **Wheel maths:** every pick against every ball position (10 × 10) on ciphertexts; random ball slots and bot picks
  always land in 1..10; a bot pick maps its two randoms exactly (a favourite, 3 or 7, below `BOT_FAVOURITE_CUT`,
  otherwise the ball's uniform slot), which gives 10.8% for 3 and 7 and 9.8% for every other slot; the two randoms are
  separate draws; with fixed randoms, the ball keeps the uniform slot while a bot leans to 3 or 7. The scripted-round
  tests give bots and the ball separate scripts, so they also check that bots use the bot draw and the ball the uniform
  draw.
- **cCHIP:** faucet amount and cooldown, the faucet authorizing the game as operator, the onchain disclaimer in both
  contracts, a minter that can be set only once, and only the game minting.
- **Admin:** the live round length is bounded and owner-only.
- **Solo rounds:** one transaction to play, only the ball and the total revealed, an encrypted share paid; the list of
  unclaimed rounds; no double claims and no claims by non-players; `settleAndClaim` before and after someone else
  settled; a **forged result is rejected** by the KMS signature check while the real one is accepted; out-of-range picks
  are clamped; an input without a proof is rejected.
- **Live rounds:** the pot split by points on encrypted picks; exact shares with a scripted ball (a bullseye never takes
  everything); a thin round filled with bots after the deadline; joining an expired round rejected; refunds when nobody
  picks the ball's colour; an unfunded entry scores 0, is never paid and does not dilute others; unfunded sybils cannot
  make the game pay chips that never arrived; a round closes itself at 13 humans within the FHE limits.
- **Privacy:** only the player can decrypt their own pick, points and payout (not another player, not the owner); bot
  picks cannot be decrypted by anyone, the owner included; only the ball and the total are publicly decryptable; in a
  live round each player can decrypt only their own pick, both while the round is open and after it closed.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the linters (`npm run lint`: Solidity, TypeScript and
Prettier), the Hardhat tests and the frontend build.

## Stack

Zama FHEVM (`@fhevm/solidity` 0.11), OpenZeppelin Confidential Contracts (ERC-7984), Zama SDK v3 (`@zama-fhe/sdk`) for
browser encryption, user decryption and public decryption, Hardhat, React and Vite, ethers v6.

## Disclaimer

**This project is not audited, endorsed or operated by Zama. Use at your own risk.**

- Outguess is an independent, community-built project. It is not affiliated with Zama, it is not an official Zama
  product, and Zama did not build, review, audit, endorse or operate it.
- "Zama", "FHEVM" and the Zama SDK are named only to describe the open-source technology this project is built with. All
  trademarks belong to their owners.
- The contracts run on the Sepolia testnet. cCHIP is a free play-money token with no monetary value. Never send real
  funds to these contracts.
- The same statement is stored onchain: both contracts expose `DISCLAIMER()`, which returns "Outguess is an independent
  community project, not affiliated with Zama. This project is not audited, endorsed or operated by Zama. Use at your
  own risk."
- The software is provided as is, without warranty of any kind (see [`LICENSE`](LICENSE)).

## License

MIT, see [`LICENSE`](LICENSE). The Hardhat setup started from Zama's template, see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
