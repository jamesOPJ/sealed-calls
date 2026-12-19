// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {RelayFeed} from "./RelayFeed.sol";

/// @title Which Four.meme tokens have a relayed price feed
/// @notice Anyone can ask for a token (requestFeed); the relayer checks on mainnet that it is a Four.meme token and
///         creates its feed. Sealed Calls only accepts calls on feeds created here.
contract FeedRegistry {
    address public immutable relayer;
    mapping(address feed => bool) public isFeed;
    mapping(address token => address) public feedOf;
    address[] public feeds;

    event FeedRequested(address indexed token, address indexed by);
    event FeedCreated(address indexed token, address feed, string symbol);

    error NotRelayer();
    error FeedExists(address feed);

    constructor(address relayer_) {
        relayer = relayer_;
    }

    function requestFeed(address token) external {
        address existing = feedOf[token];
        if (existing != address(0)) revert FeedExists(existing);
        emit FeedRequested(token, msg.sender);
    }

    function createFeed(address token, string calldata symbol) external returns (address feed) {
        if (msg.sender != relayer) revert NotRelayer();
        address existing = feedOf[token];
        if (existing != address(0)) revert FeedExists(existing);
        feed = address(new RelayFeed(relayer, token, symbol));
        feedOf[token] = feed;
        isFeed[feed] = true;
        feeds.push(feed);
        emit FeedCreated(token, feed, symbol);
    }

    function feedCount() external view returns (uint256) {
        return feeds.length;
    }
}
