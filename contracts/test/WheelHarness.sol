// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, euint16, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {WheelScoring} from "../WheelScoring.sol";

/// @dev Test-only harness that exposes the wheel maths. Not deployed.
contract WheelHarness is ZamaEthereumConfig, WheelScoring {
    euint8[10] private _scores;
    euint8[] private _draws;
    bool private _fixed;
    uint16[2] private _fixedRandoms; // ball, bot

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

    /// @notice Fixes the randoms behind the ball and the bot picks (on = false goes back to real randomness), so a
    ///         test can check that the ball and the bots both use the uniform mapping.
    function fixRandoms(bool on, uint16 ball, uint16 bot) external {
        _fixed = on;
        _fixedRandoms = [ball, bot];
    }

    function _ballRandom() internal override returns (euint16) {
        if (!_fixed) return super._ballRandom();
        return FHE.asEuint16(_fixedRandoms[0]);
    }

    function _botRandom() internal override returns (euint16) {
        if (!_fixed) return super._botRandom();
        return FHE.asEuint16(_fixedRandoms[1]);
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
