// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title Chip (cCHIP)
/// @notice Play-money ERC-7984 confidential token used as the stake in Outguess.
///         Balances and transfer amounts are encrypted. Anyone can claim free chips
///         from the faucet once per cooldown period. The game contract is the minter
///         so it can buy the house bots into each round.
/// @dev Independent community project, not affiliated with Zama and not an official Zama product.
///      cCHIP is a free testnet play-money token with no monetary value.
///      This project is not audited, endorsed or operated by Zama. Use at your own risk.
contract Chip is ERC7984, ZamaEthereumConfig, Ownable {
    /// @notice The project's disclaimer, stored onchain so anyone can read it from the verified contract.
    string public constant DISCLAIMER =
        "Outguess is an independent community project, not affiliated with Zama. "
        "This project is not audited, endorsed or operated by Zama. Use at your own risk.";

    uint64 public constant FAUCET_AMOUNT = 100 * 1e6; // 100 cCHIP (6 decimals)
    uint256 public constant FAUCET_COOLDOWN = 1 hours;

    address public minter;
    mapping(address account => uint256 timestamp) public lastFaucetClaim;

    event MinterUpdated(address indexed minter);
    event FaucetClaimed(address indexed account);

    error NotMinter();
    error MinterAlreadySet();
    error FaucetCooldown(uint256 availableAt);

    constructor(address initialOwner) ERC7984("Outguess Chip", "cCHIP", "") Ownable(initialOwner) {}

    /// @notice Sets the game contract as the minter. Can be called once, so the owner cannot later
    ///         take minting away from the game (which would freeze open rounds).
    function setMinter(address newMinter) external onlyOwner {
        if (minter != address(0)) revert MinterAlreadySet();
        minter = newMinter;
        emit MinterUpdated(newMinter);
    }

    /// @notice Claim 100 free cCHIP. The minted amount is public (it is a faucet),
    ///         but the resulting balance stays encrypted. For one-click onboarding the claim also
    ///         authorizes the game contract (the minter) to take entry stakes for 30 days.
    function faucet() external {
        uint256 availableAt = lastFaucetClaim[msg.sender] + FAUCET_COOLDOWN;
        if (lastFaucetClaim[msg.sender] != 0 && block.timestamp < availableAt) revert FaucetCooldown(availableAt);
        lastFaucetClaim[msg.sender] = block.timestamp;
        _mint(msg.sender, FHE.asEuint64(FAUCET_AMOUNT));
        if (minter != address(0)) _setOperator(msg.sender, minter, uint48(block.timestamp + 30 days));
        emit FaucetClaimed(msg.sender);
    }

    /// @notice Mint chips (used by the game to stake on behalf of house bots).
    function mint(address to, uint64 amount) external {
        if (msg.sender != minter) revert NotMinter();
        _mint(to, FHE.asEuint64(amount));
    }
}
