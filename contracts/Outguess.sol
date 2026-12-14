// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Chip} from "./Chip.sol";
import {WheelScoring} from "./WheelScoring.sol";

/// @title Outguess — a confidential red/green wheel
/// @notice Everyone stakes 10 cCHIP and secretly picks a slot on a wheel numbered 1 to 10 (odd = RED,
///         even = GREEN, 10 sits next to 1). When the round closes, the contract drops a ball on a slot drawn
///         with onchain FHE randomness. Picks of the wrong colour score nothing. Picks of the right colour score
///         by how close they are to the ball (4 / 2 / 1 points), and the pot is split in proportion to points:
///         a bullseye gets the biggest share but does not take everything.
///
///         Why FHE: picks are encrypted in the browser, so nobody can copy or avoid anyone else. The ball is drawn
///         encrypted inside the closing transaction, so nobody (players, validators, the deployer) knows where it
///         lands before it is final, nobody can revert a losing play, and the house cannot see a pick to aim the
///         ball. Only the ball position and the total points are ever publicly decrypted, with a KMS proof checked
///         onchain. Each player's pick, points and payout stay encrypted: payouts are confidential ERC-7984
///         transfers, so winners and losers look the same onchain when every player claims. The app sends the
///         claim before it shows a player their result, but a player who leaves before that never claims.
///
///         House bots fill every round up to 7 players, and at least 3 bots sit in every round however many humans
///         join. Their picks are drawn with the same FHE randomness, so nobody, not even the deployer, knows what
///         they played. Bots have a small, published preference for slots 3 and 7 (10.8% each, every other slot
///         9.8%, see WheelScoring), so outguessing them is a real choice; the ball itself stays uniform.
///         Someone who controls every other human seat knows those seats' points, so from the public
///         total they learn the sum of one player's points and the bots' points. That reveals the player's points
///         exactly only when the player and all bots scored 0 (about 1 round in 16 with 3 bots) or all hit a
///         bullseye; otherwise it only narrows them statistically.
/// @dev Independent community project, not affiliated with Zama and not an official Zama product.
///      This project is not audited, endorsed or operated by Zama. Use at your own risk.
contract Outguess is ZamaEthereumConfig, Ownable, WheelScoring {
    /// @notice The project's disclaimer, stored onchain so anyone can read it from the verified contract.
    string public constant DISCLAIMER =
        "Outguess is an independent community project, not affiliated with Zama. "
        "This project is not audited, endorsed or operated by Zama. Use at your own risk.";

    enum Status {
        None,
        Open,
        Revealing,
        Settled
    }

    struct Round {
        Status status;
        bool solo;
        bool refund; // nobody scored (every paid pick had the wrong colour): every paid stake is returned
        uint8 humans;
        uint8 bots;
        uint8 clearTarget; // where the ball landed, 1..10, once settled
        uint8 clearPoints; // total points of the crowd, once settled
        uint64 deadline;
        uint64 pot; // nominal pot: entry fee x crowd size (counts entries whose stake never arrived)
        uint64 pointValue; // nominal value of one point: pot / total points (exact when every stake arrived)
        euint64 paidPot; // stakes that actually arrived (an unfunded entry adds 0)
        euint64 paidPointValue; // paidPot / total points: what one point is actually paid
        euint8 target;
        euint8 totalPoints;
    }

    struct Entry {
        address player; // address(0) for house bots
        bool claimed;
        euint8 pick; // 1..10
        ebool paid; // did the stake transfer actually succeed (used for refunds)
        euint8 key; // 3 · pick, precomputed for the scoring lookup
        euint64 mask; // 7 if the stake arrived, 0 otherwise: an unpaid entry scores 0
        euint8 points; // 0, 1, 2 or 4
        euint64 payout;
    }

    struct RoundView {
        uint256 id;
        Status status;
        bool solo;
        bool refund;
        uint8 humans;
        uint8 bots;
        uint8 clearTarget;
        uint8 clearPoints;
        uint64 deadline;
        uint64 pot; // nominal: entry fee x crowd size
        uint64 pointValue; // nominal: pot / total points (upper bound if some stake did not arrive)
    }

    uint8 public constant MIN_CROWD = 7;
    uint8 public constant MIN_BOTS = 3; // random noise in the public total, whoever else joined
    uint8 public constant MAX_ENTRIES = 16;
    uint8 public constant MAX_HUMANS = MAX_ENTRIES - MIN_BOTS; // a live round closes itself at 13 humans
    uint64 public constant ENTRY_FEE = 10 * 1e6; // 10 cCHIP

    // solhint-disable-next-line immutable-vars-naming
    Chip public immutable chip; // lower-case on purpose: the public getter chip() is part of the frontend ABI
    uint64 public liveDuration = 5 minutes;
    uint256 public roundCount;
    uint256 public liveRound;

    mapping(uint256 roundId => Round round) private _rounds;
    mapping(uint256 roundId => Entry[] entries) private _entries;
    mapping(uint256 roundId => mapping(address player => uint256 indexPlusOne)) private _entryOf;
    mapping(address player => uint256[] roundIds) private _playerRounds;

    event RoundOpened(uint256 indexed roundId, bool solo, uint64 deadline);
    event Joined(uint256 indexed roundId, address indexed player, uint8 humans);
    event RoundClosed(uint256 indexed roundId, uint8 humans, uint8 bots, bytes32[] revealHandles);
    /// @dev pointValue is nominal (pot / totalPoints): exact when every stake arrived, otherwise an upper bound.
    event RoundSettled(uint256 indexed roundId, uint8 target, uint8 totalPoints, uint64 pointValue);
    event Claimed(uint256 indexed roundId, address indexed player);

    error RoundNotOpen();
    error RoundExpired();
    error RoundStillRunning();
    error RoundFull();
    error AlreadyJoined();
    error NotRevealing();
    error NotSettled();
    error NotAPlayer();
    error AlreadyClaimed();
    error EmptyProof();
    error InvalidDuration();

    constructor(Chip chip_, address initialOwner) Ownable(initialOwner) {
        chip = chip_;
    }

    // ---------------------------------------------------------------------
    // Playing
    // ---------------------------------------------------------------------

    /// @notice Play instantly against 6 house bots. Joins, fills the crowd, drops the ball and scores in one tx.
    /// @dev Requires the game to be an operator of the caller's cCHIP (the faucet sets this up).
    function playSolo(externalEuint8 encryptedPick, bytes calldata inputProof) external returns (uint256 roundId) {
        roundId = _openRound(true, uint64(block.timestamp));
        _join(roundId, encryptedPick, inputProof);
        _close(roundId);
    }

    /// @notice Join the live public round (a new one is opened if needed).
    function joinLive(externalEuint8 encryptedPick, bytes calldata inputProof) external returns (uint256 roundId) {
        roundId = liveRound;
        if (roundId == 0 || _rounds[roundId].status != Status.Open) {
            roundId = _openRound(false, uint64(block.timestamp) + liveDuration);
            liveRound = roundId;
        }
        Round storage r = _rounds[roundId];
        if (block.timestamp >= r.deadline) revert RoundExpired();
        _join(roundId, encryptedPick, inputProof);
        // A full round closes itself.
        if (r.humans == MAX_HUMANS) _close(roundId);
    }

    /// @notice Close a live round once its deadline has passed: bots fill the crowd and the ball drops.
    ///         Anyone can call it.
    function close(uint256 roundId) external {
        Round storage r = _rounds[roundId];
        if (r.status != Status.Open) revert RoundNotOpen();
        if (block.timestamp < r.deadline) revert RoundStillRunning();
        _close(roundId);
    }

    /// @notice Publish the KMS-signed public decryption of the ball position and the total points.
    ///         Anyone can call it.
    /// @param abiEncodedCleartexts ABI-encoded (target, totalPoints), in the order of revealHandles
    /// @param decryptionProof KMS signatures over the handles and clear values
    function finalize(uint256 roundId, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external {
        _finalize(roundId, abiEncodedCleartexts, decryptionProof);
    }

    /// @notice Claim your result, winner or not. The payout is an encrypted amount (possibly zero), so a claim
    ///         does not show whether the player won.
    /// @dev    Winners and losers look the same onchain only when every player of the round claims. A player can
    ///         read their own points before claiming (they can be user-decrypted once the round closes), so a player
    ///         who skips the claim after scoring 0 stands out as a likely loser. The app sends the claim
    ///         (settleAndClaim) before it shows a player their result. It never claims on its own: a player who
    ///         leaves the app before that never claims.
    function claim(uint256 roundId) external {
        _claim(roundId);
    }

    /// @notice One-click settlement: publishes the KMS-verified result if nobody has yet, then claims.
    function settleAndClaim(
        uint256 roundId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        if (_rounds[roundId].status == Status.Revealing) _finalize(roundId, abiEncodedCleartexts, decryptionProof);
        _claim(roundId);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice Handles that get publicly decrypted when a round closes, in the order `finalize` expects:
    ///         [ball position, total points].
    function revealHandles(uint256 roundId) public view returns (bytes32[] memory handles) {
        Round storage r = _rounds[roundId];
        handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(r.target);
        handles[1] = FHE.toBytes32(r.totalPoints);
    }

    function getRound(uint256 roundId) public view returns (RoundView memory v) {
        Round storage r = _rounds[roundId];
        v = RoundView({
            id: roundId,
            status: r.status,
            solo: r.solo,
            refund: r.refund,
            humans: r.humans,
            bots: r.bots,
            clearTarget: r.clearTarget,
            clearPoints: r.clearPoints,
            deadline: r.deadline,
            pot: r.pot,
            pointValue: r.pointValue
        });
    }

    /// @notice The most recent rounds, newest first.
    function recentRounds(uint256 count) external view returns (RoundView[] memory list) {
        uint256 n = count > roundCount ? roundCount : count;
        list = new RoundView[](n);
        for (uint256 i = 0; i < n; i++) list[i] = getRound(roundCount - i);
    }

    /// @notice Encrypted handles of a player's entry. Only that player (and this contract) can decrypt them.
    function getEntry(
        uint256 roundId,
        address player
    ) external view returns (bool joined, bool claimed, bytes32 pick, bytes32 points, bytes32 payout) {
        uint256 idx = _entryOf[roundId][player];
        if (idx == 0) return (false, false, bytes32(0), bytes32(0), bytes32(0));
        Entry storage e = _entries[roundId][idx - 1];
        return (true, e.claimed, FHE.toBytes32(e.pick), FHE.toBytes32(e.points), FHE.toBytes32(e.payout));
    }

    /// @notice Encrypted pick handles of every entry in a round (bots included). Useful to show on the ACL that
    ///         only each pick's own player (and this contract, to compute) holds rights on it: nobody else.
    function entryPickHandles(
        uint256 roundId
    ) external view returns (address[] memory players, bytes32[] memory picks) {
        Entry[] storage list = _entries[roundId];
        players = new address[](list.length);
        picks = new bytes32[](list.length);
        for (uint256 i = 0; i < list.length; i++) {
            players[i] = list[i].player;
            picks[i] = FHE.toBytes32(list[i].pick);
        }
    }

    function playerRounds(address player) external view returns (uint256[] memory) {
        return _playerRounds[player];
    }

    /// @notice Rounds the player joined and has not claimed yet (open, waiting for the reveal, or unclaimed).
    function unclaimedRounds(address player) external view returns (uint256[] memory ids) {
        uint256[] storage all = _playerRounds[player];
        uint256 n;
        ids = new uint256[](all.length);
        for (uint256 i = 0; i < all.length; i++) {
            uint256 id = all[i];
            if (!_entries[id][_entryOf[id][player] - 1].claimed) ids[n++] = id;
        }
        // Shrink the array to the n entries actually filled (cheaper than copying into a second array).
        // solhint-disable-next-line no-inline-assembly
        assembly {
            mstore(ids, n)
        }
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    /// @notice Length of a live round, bounded so the owner cannot make live rounds unjoinable or endless.
    function setLiveDuration(uint64 duration) external onlyOwner {
        if (duration < 1 minutes || duration > 1 hours) revert InvalidDuration();
        liveDuration = duration;
    }

    // ---------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------

    function _openRound(bool solo, uint64 deadline) internal returns (uint256 roundId) {
        roundId = ++roundCount;
        Round storage r = _rounds[roundId];
        r.status = Status.Open;
        r.solo = solo;
        r.deadline = deadline;
        r.paidPot = FHE.asEuint64(0);
        FHE.allowThis(r.paidPot);
        emit RoundOpened(roundId, solo, deadline);
    }

    function _join(uint256 roundId, externalEuint8 encryptedPick, bytes calldata inputProof) internal {
        Round storage r = _rounds[roundId];
        if (_entryOf[roundId][msg.sender] != 0) revert AlreadyJoined();
        if (r.humans >= MAX_HUMANS) revert RoundFull();
        // Only accept freshly proven inputs. With an empty proof, fromExternal would accept any handle the
        // sender is allowed on, of any FHE type, which could poison the scoring of the whole round.
        if (inputProof.length == 0) revert EmptyProof();

        // Clamp to the wheel so a malformed input cannot break the scoring.
        euint8 pick = FHE.max(FHE.min(FHE.fromExternal(encryptedPick, inputProof), SLOTS), 1);

        // Take the stake. ERC-7984 never reverts on insufficient balance, it moves 0 instead,
        // so we record whether the full fee actually arrived: unpaid entries score nothing and are never paid.
        euint64 fee = FHE.asEuint64(ENTRY_FEE);
        FHE.allowTransient(fee, address(chip));
        euint64 transferred = chip.confidentialTransferFrom(msg.sender, address(this), fee);
        ebool paid = FHE.eq(transferred, ENTRY_FEE);
        r.paidPot = FHE.add(r.paidPot, FHE.select(paid, fee, FHE.asEuint64(0)));
        FHE.allowThis(r.paidPot);

        // Precompute the scoring inputs now, so closing a full round stays cheap.
        euint8 key = _pickKey(pick);
        euint64 mask = FHE.select(paid, FHE.asEuint64(SCORE_MASK), FHE.asEuint64(0));

        r.humans += 1;
        r.pot += ENTRY_FEE;

        FHE.allowThis(pick);
        FHE.allow(pick, msg.sender);
        FHE.allowThis(paid);
        FHE.allowThis(key);
        FHE.allowThis(mask);

        _entries[roundId].push(
            Entry({
                player: msg.sender,
                claimed: false,
                pick: pick,
                paid: paid,
                key: key,
                mask: mask,
                points: euint8.wrap(0),
                payout: euint64.wrap(0)
            })
        );
        _entryOf[roundId][msg.sender] = _entries[roundId].length;
        _playerRounds[msg.sender].push(roundId);
        emit Joined(roundId, msg.sender, r.humans);
    }

    // solhint-disable-next-line function-max-lines
    function _close(uint256 roundId) internal {
        Round storage r = _rounds[roundId];
        Entry[] storage list = _entries[roundId];

        // House bots fill the crowd up to MIN_CROWD, with FHE-random picks nobody can read (with the small,
        // published lean to 3 and 7 of _drawBotPick). At least MIN_BOTS always join: otherwise sybil seats (even
        // unfunded ones, which always score 0) could replace every bot, and the public total points would equal
        // the one real player's points.
        uint8 bots = r.humans < MIN_CROWD ? MIN_CROWD - r.humans : 0;
        if (bots < MIN_BOTS) bots = MIN_BOTS;
        {
            euint64 botMask = FHE.asEuint64(SCORE_MASK);
            FHE.allowThis(botMask);
            for (uint8 i = 0; i < bots; i++) {
                euint8 botPick = _drawBotPick();
                euint8 botKey = _pickKey(botPick);
                FHE.allowThis(botPick);
                FHE.allowThis(botKey);
                list.push(
                    Entry({
                        player: address(0),
                        claimed: true,
                        pick: botPick,
                        paid: ebool.wrap(0),
                        key: botKey,
                        mask: botMask,
                        points: euint8.wrap(0),
                        payout: euint64.wrap(0)
                    })
                );
            }
        }
        r.bots = bots;
        {
            uint64 botStake = ENTRY_FEE * bots;
            r.pot += botStake;
            r.paidPot = FHE.add(r.paidPot, botStake);
            FHE.allowThis(r.paidPot);
            chip.mint(address(this), botStake);
        }

        // Drop the ball: a uniform encrypted slot nobody knows until the KMS reveals it.
        euint8 target = _drawSlot();
        r.target = target;
        FHE.allowThis(target);
        r.totalPoints = _score(list, target);
        FHE.allowThis(r.totalPoints);

        FHE.makePubliclyDecryptable(r.target);
        FHE.makePubliclyDecryptable(r.totalPoints);

        r.status = Status.Revealing;
        if (liveRound == roundId) liveRound = 0;
        emit RoundClosed(roundId, r.humans, bots, revealHandles(roundId));
    }

    /// @dev Scores every pick against the ball on ciphertexts and returns the total points.
    ///      The sum is a balanced tree (at most 16 x 4 = 64 points, fits in a euint8), so its depth is logarithmic.
    function _score(Entry[] storage list, euint8 ball) internal returns (euint8) {
        euint8 ballKey = _ballKey(ball);
        euint64 lut = FHE.asEuint64(POINTS_LUT);
        uint256 n = list.length;
        euint8[] memory work = new euint8[](n);
        for (uint256 i = 0; i < n; i++) {
            Entry storage e = list[i];
            euint8 pts = _points(e.key, ballKey, lut, e.mask);
            FHE.allowThis(pts);
            if (e.player != address(0)) FHE.allow(pts, e.player);
            e.points = pts;
            work[i] = pts;
        }
        uint256 len = n;
        while (len > 1) {
            uint256 half = (len + 1) / 2;
            for (uint256 i = 0; i < len / 2; i++) work[i] = FHE.add(work[2 * i], work[2 * i + 1]);
            if (len % 2 == 1) work[len / 2] = work[len - 1];
            len = half;
        }
        return work[0];
    }

    function _finalize(uint256 roundId, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) internal {
        Round storage r = _rounds[roundId];
        if (r.status != Status.Revealing) revert NotRevealing();

        FHE.checkSignatures(revealHandles(roundId), abiEncodedCleartexts, decryptionProof);
        (uint256 target, uint256 total) = abi.decode(abiEncodedCleartexts, (uint256, uint256));
        r.clearTarget = uint8(target);
        r.clearPoints = uint8(total);

        if (total == 0) {
            r.refund = true;
        } else {
            r.pointValue = r.pot / uint64(total);
            // Pay out of the stakes that actually arrived, never out of other rounds' escrow.
            r.paidPointValue = FHE.div(r.paidPot, uint64(total));
            FHE.allowThis(r.paidPointValue);
        }
        r.status = Status.Settled;
        emit RoundSettled(roundId, r.clearTarget, r.clearPoints, r.pointValue);
    }

    function _claim(uint256 roundId) internal {
        Round storage r = _rounds[roundId];
        if (r.status != Status.Settled) revert NotSettled();
        uint256 idx = _entryOf[roundId][msg.sender];
        if (idx == 0) revert NotAPlayer();
        Entry storage e = _entries[roundId][idx - 1];
        if (e.claimed) revert AlreadyClaimed();
        e.claimed = true;

        euint64 payout;
        if (r.refund) {
            payout = FHE.select(e.paid, FHE.asEuint64(ENTRY_FEE), FHE.asEuint64(0));
        } else {
            // points is already 0 for an unpaid entry.
            payout = FHE.mul(r.paidPointValue, FHE.asEuint64(e.points));
        }

        FHE.allowThis(payout);
        FHE.allow(payout, msg.sender);
        FHE.allowTransient(payout, address(chip));
        e.payout = payout;
        chip.confidentialTransfer(msg.sender, payout);
        emit Claimed(roundId, msg.sender);
    }
}
