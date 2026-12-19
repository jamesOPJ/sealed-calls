// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Relayed prices of Four.meme tokens, for BNB Chain testnet
/// @notice Four.meme runs on BNB Chain mainnet; the Zama protocol on BNB Chain is testnet only. The relayer copies a
///         token's mainnet price (its bonding curve, or its deepest PancakeSwap pool once it has graduated) into rounds
///         here, keyed by the token's mainnet address. Each round records the mainnet block it was read at, so anyone
///         can check it against mainnet. Prices are in the token's quote currency, one whole token, 18 decimals.
/// @dev Trusted component: only the relayer can push. It cannot change or delete a pushed round. Any token address
///      can be asked about; a token the relayer never prices simply has no rounds.
contract PriceBook {
    struct Round {
        int256 answer;
        uint64 updatedAt;
        uint64 sourceBlock;
    }

    address public immutable relayer;
    mapping(address token => Round[]) private _rounds;

    event Pushed(address indexed token, uint80 indexed roundId, int256 answer, uint64 sourceBlock);

    error NotRelayer();
    error BadAnswer();
    error LengthMismatch();
    error NoData();

    constructor(address relayer_) {
        relayer = relayer_;
    }

    /// @notice Push one price per token, all read at the same mainnet block.
    function push(address[] calldata tokens, int256[] calldata answers, uint64 sourceBlock) external {
        if (msg.sender != relayer) revert NotRelayer();
        if (tokens.length != answers.length) revert LengthMismatch();
        for (uint256 i = 0; i < tokens.length; i++) {
            if (answers[i] <= 0) revert BadAnswer();
            Round[] storage rounds = _rounds[tokens[i]];
            rounds.push(Round(answers[i], uint64(block.timestamp), sourceBlock));
            emit Pushed(tokens[i], uint80(rounds.length), answers[i], sourceBlock);
        }
    }

    function latestRound(address token) external view returns (uint80) {
        return uint80(_rounds[token].length);
    }

    /// @dev Like Chainlink's latestRoundData, but returns zeros for a token without rounds instead of reverting.
    function latestRoundData(address token) external view returns (uint80, int256, uint256, uint256, uint80) {
        uint256 n = _rounds[token].length;
        if (n == 0) return (0, 0, 0, 0, 0);
        return getRoundData(token, uint80(n));
    }

    /// @dev Round ids start at 1. Reverts for a round that does not exist.
    function getRoundData(address token, uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        Round[] storage rounds = _rounds[token];
        if (roundId == 0 || roundId > rounds.length) revert NoData();
        Round memory r = rounds[roundId - 1];
        return (roundId, r.answer, r.updatedAt, r.updatedAt, roundId);
    }

    function sourceBlockOf(address token, uint80 roundId) external view returns (uint64) {
        Round[] storage rounds = _rounds[token];
        if (roundId == 0 || roundId > rounds.length) revert NoData();
        return rounds[roundId - 1].sourceBlock;
    }
}
