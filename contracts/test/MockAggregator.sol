// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Chainlink AggregatorV3 stand-in for tests: rounds are pushed by the test with explicit timestamps.
contract MockAggregator {
    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    uint8 public constant decimals = 8;
    // Real proxies encode the phase in the top 16 bits of the round id; use phase 1 so ids look like Chainlink's.
    uint80 public constant PHASE_OFFSET = uint80(1) << 64;
    uint64 public latestAggregatorRound;
    mapping(uint64 => Round) private rounds;

    function push(int256 answer, uint256 updatedAt) external returns (uint80 roundId) {
        latestAggregatorRound += 1;
        rounds[latestAggregatorRound] = Round(answer, updatedAt);
        return PHASE_OFFSET | latestAggregatorRound;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(PHASE_OFFSET | latestAggregatorRound);
    }

    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[uint64(roundId)];
        require(r.updatedAt != 0, "No data present");
        return (roundId, r.answer, r.updatedAt, r.updatedAt, roundId);
    }
}
