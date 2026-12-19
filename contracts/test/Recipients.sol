// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface ISealedCalls {
    function post(address, uint64, uint128, bytes32, bytes32, bytes calldata) external payable returns (uint256);
    function buy(uint256) external payable;
    function withdraw() external;
}

/// @notice A caller or buyer contract that rejects BNB (or burns all gas) until told otherwise.
contract HostileAccount {
    ISealedCalls public immutable market;
    uint8 public mode; // 0 accept, 1 revert, 2 burn all gas

    constructor(ISealedCalls market_) {
        market = market_;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function post(address feed, uint64 expiry, uint128 price, bytes32 up, bytes32 move, bytes calldata proof) external payable {
        market.post{value: msg.value}(feed, expiry, price, up, move, proof);
    }

    function buy(uint256 id) external payable {
        market.buy{value: msg.value}(id);
    }

    function withdraw() external {
        market.withdraw();
    }

    receive() external payable {
        if (mode == 1) revert("no BNB");
        if (mode == 2) {
            while (true) {}
        }
    }
}
