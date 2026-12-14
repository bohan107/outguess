// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, euint16, euint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title WheelScoring — encrypted maths of the Outguess wheel
/// @notice The wheel has 10 slots, 1 to 10, in a circle (10 sits next to 1). Odd slots are RED, even slots
///         are GREEN, so colours alternate around the wheel.
///         A pick of the same colour as the ball scores by how far it is from the ball around the wheel:
///         on the ball = 4 points, 2 slots away = 2 points, 4 slots away = 1 point.
///         A pick of the other colour is always an odd number of slots away and scores 0.
///         The ball is uniform and the wheel is a circle, so against the ball alone every slot is equally good:
///         no number has an edge.
///
///         House bots are not quite uniform: they have a small, published preference for slots 3 and 7 (both
///         RED). A bot picks 3 with probability 10.8%, 7 with 10.8%, and every other slot with 9.8% (exact
///         values at BOT_FAVOURITE_CUT). So a bot is RED about 51% of the time, and a GREEN pick shares the pot
///         with fewer bot points on average: outguessing the bots is a real, small choice. Each bot's actual
///         pick stays encrypted and is never revealed; only this preference is public.
///
/// @dev    Scoring is a lookup in an encrypted shift: with u = pick + (10 - ball), in [1, 19], the offset of the
///         pick from the ball around the wheel is u mod 10, and POINTS_LUT stores the points of every u in 3-bit
///         fields. points = (POINTS_LUT >> 3u) & 7. Both 3·pick and 3·(10 - ball) are precomputed, so scoring a
///         pick at close costs one add, one shift and one and (about 0.33M HCU instead of about 0.9M for
///         compare-and-select chains). The `mask` (7, or 0 for an entry whose stake never arrived) replaces
///         the final `& 7`, so unpaid entries score 0 for free.
///         Independent community project, not affiliated with Zama and not an official Zama product.
///         This project is not audited, endorsed or operated by Zama. Use at your own risk.
abstract contract WheelScoring {
    uint8 public constant SLOTS = 10;

    /// @notice A bot takes a favourite slot when its second 16-bit random r2 is below this cut:
    ///         1312 of the 65536 values, about 2%. The favourite is BOT_FAVOURITE_EVEN when r2 is even and
    ///         BOT_FAVOURITE_ODD when r2 is odd (656 values each). Otherwise the bot picks a uniform slot from
    ///         its first random r1, exactly like the ball. Exact chances of a bot pick, out of 2^32:
    ///         slot 3: 463851488 (10.7999%), slot 7: 463915712 (10.8014%),
    ///         slots 1, 2, 4, 6, 9: 420924096 each (9.8004%), slots 5, 8, 10: 420859872 each (9.7989%).
    uint16 public constant BOT_FAVOURITE_CUT = 1312;
    /// @notice The bot's favourite slot when r2 is even.
    uint8 public constant BOT_FAVOURITE_EVEN = 3;
    /// @notice The bot's favourite slot when r2 is odd. 7 = 3 | 4: the even favourite with bit 2 set.
    uint8 public constant BOT_FAVOURITE_ODD = 7;

    /// @dev Points for offsets 0..9 are [4,0,2,0,1,0,1,0,2,0]; field u (3 bits at 3u) holds points[u % 10], u = 0..19.
    uint64 internal constant POINTS_LUT = 0x81042102041084;
    uint64 internal constant SCORE_MASK = 7;

    /// @dev 3 · pick, precomputed when the pick enters the round.
    function _pickKey(euint8 pick) internal returns (euint8) {
        return FHE.mul(pick, 3);
    }

    /// @dev 3 · (10 - ball), computed once per round.
    function _ballKey(euint8 ball) internal returns (euint8) {
        return FHE.mul(FHE.sub(SLOTS, ball), 3);
    }

    /// @dev Points (0, 1, 2 or 4) of a pick, from its key and the ball key. `lut` is POINTS_LUT as a ciphertext
    ///      (created once per round); `mask` is SCORE_MASK, or 0 to make the entry score nothing.
    function _points(euint8 pickKey, euint8 ballKey, euint64 lut, euint64 mask) internal returns (euint8) {
        return FHE.asEuint8(FHE.and(FHE.shr(lut, FHE.add(pickKey, ballKey)), mask));
    }

    /// @dev The uniform slot of a 16-bit random r: floor(r · 10 / 2^16) + 1, in [1, 10]. Each slot gets 6553 or
    ///      6554 of the 65536 values, so the bias is below 0.02%. The ball and the bots both use this mapping.
    function _slotFrom(euint16 r) internal returns (euint8) {
        return FHE.add(FHE.asEuint8(FHE.shr(FHE.mul(FHE.asEuint32(r), 10), 16)), 1);
    }

    /// @dev The 16-bit random behind the ball: one onchain FHE draw. Virtual only so a test harness can fix it.
    function _ballRandom() internal virtual returns (euint16) {
        return FHE.randEuint16();
    }

    /// @dev A uniformly random encrypted slot in [1, 10] for the ball, drawn with onchain FHE randomness.
    function _drawSlot() internal virtual returns (euint8) {
        return _slotFrom(_ballRandom());
    }

    /// @dev A bot pick from two 16-bit randoms: if r2 < BOT_FAVOURITE_CUT, the favourite (3 if r2 is even,
    ///      7 if r2 is odd); otherwise the uniform slot of r1 (_slotFrom, the same mapping as the ball).
    ///      The favourite is 3 | ((r2 & 1) << 2), with three cheap scalar bit ops, then one select.
    function _botPickFrom(euint16 r1, euint16 r2) internal returns (euint8) {
        euint8 favourite = FHE.or(FHE.shl(FHE.and(FHE.asEuint8(r2), 1), 2), BOT_FAVOURITE_EVEN);
        return FHE.select(FHE.lt(r2, BOT_FAVOURITE_CUT), favourite, _slotFrom(r1));
    }

    /// @dev The two independent 16-bit randoms of a bot pick (two separate onchain FHE draws). Virtual only so a
    ///      test harness can fix them.
    function _botRandoms() internal virtual returns (euint16 r1, euint16 r2) {
        r1 = FHE.randEuint16();
        r2 = FHE.randEuint16();
    }

    /// @dev A bot pick drawn with onchain FHE randomness: two independent 16-bit randoms, see _botPickFrom.
    function _drawBotPick() internal virtual returns (euint8) {
        (euint16 r1, euint16 r2) = _botRandoms();
        return _botPickFrom(r1, r2);
    }
}
