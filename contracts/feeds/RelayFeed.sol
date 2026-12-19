// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Relayed price of one Four.meme token, for BNB Chain testnet
/// @notice Four.meme runs on BNB Chain mainnet; the Zama protocol on BNB Chain is testnet only. The relayer copies the
///         token's mainnet price (bonding curve, or the deepest PancakeSwap pool once the token has graduated) into
///         rounds here. Each round records the mainnet block it was read at, so anyone can check it against mainnet.
///         Read like a Chainlink AggregatorV3: price in BNB per whole token, 18 decimals.
/// @dev Trusted component: only the relayer can push. It cannot change or delete a pushed round.
contract RelayFeed {
    struct Round {
        int256 answer;
        uint64 updatedAt;
        uint64 sourceBlock;
    }

    uint8 public constant decimals = 18;
    address public immutable relayer;
    address public immutable token;
    string public symbol;
    Round[] private _rounds;

    event Pushed(uint80 indexed roundId, int256 answer, uint64 sourceBlock);

    error NotRelayer();
    error BadAnswer();
    error NoData();

    constructor(address relayer_, address token_, string memory symbol_) {
        relayer = relayer_;
        token = token_;
        symbol = symbol_;
    }

    function push(int256 answer, uint64 sourceBlock) external returns (uint80 roundId) {
        if (msg.sender != relayer) revert NotRelayer();
        if (answer <= 0) revert BadAnswer();
        _rounds.push(Round(answer, uint64(block.timestamp), sourceBlock));
        roundId = uint80(_rounds.length);
        emit Pushed(roundId, answer, sourceBlock);
    }

    function description() external view returns (string memory) {
        return string.concat(symbol, " / BNB (relayed from BNB Chain mainnet)");
    }

    function latestRound() external view returns (uint80) {
        return uint80(_rounds.length);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(uint80(_rounds.length));
    }

    /// @dev Round ids start at 1. Reverts for a round that does not exist, like Chainlink.
    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        if (roundId == 0 || roundId > _rounds.length) revert NoData();
        Round memory r = _rounds[roundId - 1];
        return (roundId, r.answer, r.updatedAt, r.updatedAt, roundId);
    }

    function sourceBlockOf(uint80 roundId) external view returns (uint64) {
        if (roundId == 0 || roundId > _rounds.length) revert NoData();
        return _rounds[roundId - 1].sourceBlock;
    }
}
