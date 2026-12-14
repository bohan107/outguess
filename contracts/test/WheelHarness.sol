// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, euint16, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {WheelScoring} from "../WheelScoring.sol";

/// @dev Test-only harness that exposes the wheel maths. Not deployed.
contract WheelHarness is ZamaEthereumConfig, WheelScoring {
    euint8[10] private _scores;
    euint8[] private _draws;
    bytes32[2] private _randoms;
    bool private _fixed;
    uint16[3] private _fixedRandoms; // ball, bot r1, bot r2

    /// @notice Scores every pick 1..10 against an encrypted ball position, exactly as the game does.
    function scoreAll(externalEuint8 encryptedBall, bytes calldata inputProof) external {
        euint8 ballKey = _ballKey(FHE.fromExternal(encryptedBall, inputProof));
        euint64 lut = FHE.asEuint64(POINTS_LUT);
        euint64 mask = FHE.asEuint64(SCORE_MASK);
        for (uint8 pick = 1; pick <= SLOTS; pick++) {
            euint8 p = _points(_pickKey(FHE.asEuint8(pick)), ballKey, lut, mask);
            FHE.allowThis(p);
            FHE.allow(p, msg.sender);
            _scores[pick - 1] = p;
        }
    }

    /// @notice Draws `count` ball slots (bots = false) or bot picks (bots = true) with the onchain randomness.
    function draw(uint8 count, bool bots) external {
        delete _draws;
        for (uint8 i = 0; i < count; i++) _keep(bots ? _drawBotPick() : _drawSlot());
    }

    /// @notice Maps plaintext random pairs (r1s[i], r2s[i]) to bot picks with the game's code, on trivially
    ///         encrypted inputs, so a test can check the exact mapping at chosen values.
    function botPicksFrom(uint16[] calldata r1s, uint16[] calldata r2s) external {
        delete _draws;
        for (uint256 i = 0; i < r1s.length; i++) _keep(_botPickFrom(FHE.asEuint16(r1s[i]), FHE.asEuint16(r2s[i])));
    }

    /// @notice Draws the two randoms of one bot pick, exactly as _drawBotPick does, and keeps their handles.
    function botRandoms() external {
        (euint16 r1, euint16 r2) = _botRandoms();
        FHE.allowThis(r1);
        FHE.allowThis(r2);
        FHE.allow(r1, msg.sender);
        FHE.allow(r2, msg.sender);
        _randoms = [FHE.toBytes32(r1), FHE.toBytes32(r2)];
    }

    function randoms() external view returns (bytes32[2] memory) {
        return _randoms;
    }

    /// @notice Fixes the randoms behind the ball and the bot picks (on = false goes back to real randomness), so a
    ///         test can check that the ball uses the uniform mapping and bots use the bot mapping.
    function fixRandoms(bool on, uint16 ball, uint16 r1, uint16 r2) external {
        _fixed = on;
        _fixedRandoms = [ball, r1, r2];
    }

    function _ballRandom() internal override returns (euint16) {
        if (!_fixed) return super._ballRandom();
        return FHE.asEuint16(_fixedRandoms[0]);
    }

    function _botRandoms() internal override returns (euint16, euint16) {
        if (!_fixed) return super._botRandoms();
        return (FHE.asEuint16(_fixedRandoms[1]), FHE.asEuint16(_fixedRandoms[2]));
    }

    function _keep(euint8 s) private {
        FHE.allowThis(s);
        FHE.allow(s, msg.sender);
        _draws.push(s);
    }

    function points() external view returns (bytes32[10] memory out) {
        for (uint256 i = 0; i < 10; i++) out[i] = FHE.toBytes32(_scores[i]);
    }

    function draws() external view returns (bytes32[] memory out) {
        out = new bytes32[](_draws.length);
        for (uint256 i = 0; i < _draws.length; i++) out[i] = FHE.toBytes32(_draws[i]);
    }
}
