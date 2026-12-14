// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8} from "@fhevm/solidity/lib/FHE.sol";
import {Outguess} from "../Outguess.sol";
import {Chip} from "../Chip.sol";

/// @dev Test-only: the game with scripted "random" slots, so tests can check exact totals and the refund path.
///      Not deployed. The script lists one pick per bot, then the ball as its last element. Bot picks
///      (_drawBotPick) and the ball (_drawSlot) read separate parts of it, so a game that drew the ball with the
///      bot code, or bots with the ball code, would fail the scripted tests. An empty script uses real randomness.
contract RiggedOutguess is Outguess {
    uint8[] private _bots;
    uint8 private _ball;
    uint256 private _next;
    bool private _scripted;

    constructor(Chip chip_, address initialOwner) Outguess(chip_, initialOwner) {}

    function setDraws(uint8[] calldata draws) external {
        delete _bots;
        _next = 0;
        _scripted = draws.length > 0;
        if (!_scripted) return;
        for (uint256 i = 0; i + 1 < draws.length; i++) _bots.push(draws[i]);
        _ball = draws[draws.length - 1];
    }

    function _drawSlot() internal override returns (euint8) {
        if (!_scripted) return super._drawSlot();
        return FHE.asEuint8(_ball);
    }

    function _drawBotPick() internal override returns (euint8) {
        if (!_scripted) return super._drawBotPick();
        return FHE.asEuint8(_bots[_next++ % _bots.length]);
    }
}
