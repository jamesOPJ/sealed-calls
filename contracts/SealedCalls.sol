// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint16, externalEbool, externalEuint16} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IAggregatorV3 {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @title Sealed Calls: paid trading calls that are encrypted, settled under FHE, and free when wrong
/// @notice A caller posts an encrypted call (direction and minimum move) on a Chainlink price feed and locks a bond in
///         BNB. Buyers pay BNB to decrypt it. At expiry the contract compares the call with the Chainlink price under
///         FHE and reveals only whether it was right. Right: the caller is paid. Wrong: every buyer is refunded and the
///         bond is burned. The call itself is never made public.
/// @dev No owner, no upgrade, no admin withdrawal. Parameters are constants or set once in the constructor.
contract SealedCalls is ZamaMultiChainConfig, ReentrancyGuard {
    /// @notice Targets below this move are raised to it under encryption, so trivial calls cannot pad a record.
    uint16 public constant MIN_MOVE_BPS = 100;
    uint64 public constant MIN_DURATION = 1 hours;
    uint64 public constant MAX_DURATION = 30 days;
    /// @notice A price round later than this after the moment it should describe is too stale: the call is voided.
    uint64 public constant MAX_ROUND_DELAY = 2 hours;
    /// @notice After expiry, price rounds from the call's window can still be submitted for this long; settlement waits.
    uint64 public constant TOUCH_GRACE = 1 hours;
    uint256 public constant PLATFORM_FEE_BPS = 1000;
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant MIN_NAME_BYTES = 3;
    uint256 public constant MAX_NAME_BYTES = 32;
    uint256 private constant PAY_GAS = 50_000;

    enum Status {
        Open,
        Settling,
        Right,
        Wrong,
        Void
    }

    struct Call {
        address caller;
        address feed;
        uint64 postedAt;
        uint64 expiry;
        uint128 price;
        uint128 bond;
        uint32 buyers;
        Status status;
        int256 entryPrice;
        int256 exitPrice;
        ebool up;
        euint16 moveBps;
        ebool right;
        // Touch tracking: entry is fixed by the first touch or by settlement.
        uint64 entryAt;
        uint32 touches;
        int256 high;
        int256 low;
        ebool touched;
        // After the call is over, its content becomes public (set by finalize, or by reveal for a void call).
        bool revealed;
        bool revealedUp;
        uint16 revealedMoveBps;
    }

    struct Record {
        uint32 posted;
        uint32 right;
        uint32 wrong;
        uint32 voided;
    }

    address public immutable treasury;
    uint128 public immutable minBond;
    mapping(address feed => bool) public isFeed;

    Call[] private _calls;
    mapping(uint256 id => mapping(address buyer => bool)) public hasBought;
    mapping(uint256 id => mapping(address buyer => bool)) public refunded;
    mapping(address caller => Record) private _records;
    /// @notice One running call per caller per feed, so a caller cannot post both directions at once.
    mapping(address caller => mapping(address feed => uint64)) public runningUntil;
    /// @notice Payments an address could not receive (a contract that rejects BNB); claimable with withdraw().
    mapping(address account => uint256) public owed;
    mapping(address account => string) public nameOf;
    mapping(bytes32 nameKey => address) public nameOwner;

    event Posted(uint256 indexed id, address indexed caller, address indexed feed, uint64 expiry, uint128 price, uint128 bond);
    event Bought(uint256 indexed id, address indexed buyer);
    event Settling(uint256 indexed id, int256 entryPrice, int256 exitPrice, ebool right);
    event Touched(uint256 indexed id, uint80 roundId, int256 price);
    event Revealed(uint256 indexed id, bool up, uint16 moveBps);
    event Resolved(uint256 indexed id, Status status);
    event Refunded(uint256 indexed id, address indexed buyer, uint256 amount);
    event PaymentHeld(address indexed account, uint256 amount);
    event NameSet(address indexed account, string name);

    error UnknownFeed();
    error BadExpiry();
    error ZeroPrice();
    error WrongAmount(uint256 expected);
    error CallRunning(uint64 until);
    error NotOpen();
    error Expired();
    error NotExpired();
    error OwnCall();
    error AlreadyBought();
    error BadRound();
    error NotSettling();
    error NotVoid();
    error AlreadyRevealed();
    error TooEarly();
    error TouchClosed();
    error StaleEntry();
    error NotNewExtreme();
    error PriceAvailable();
    error NothingToRefund();
    error NothingOwed();
    error TransferFailed();
    error BadName();
    error NameTaken();

    constructor(address treasury_, uint128 minBond_, address[] memory feeds) {
        treasury = treasury_;
        minBond = minBond_;
        for (uint256 i = 0; i < feeds.length; i++) {
            isFeed[feeds[i]] = true;
        }
    }

    // ------------------------------------------------------------------ profile

    /// @notice Set the name shown next to your address. 3 to 32 bytes: letters, digits, `_`, `-`, `.` or any
    ///         non-ASCII character (for example Chinese). Names are unique ignoring ASCII case; renaming frees the old one.
    function setName(string calldata name) external {
        bytes32 key = _nameKey(bytes(name));
        address holder = nameOwner[key];
        if (holder != address(0) && holder != msg.sender) revert NameTaken();
        bytes memory old = bytes(nameOf[msg.sender]);
        if (old.length != 0) delete nameOwner[_nameKey(old)];
        nameOwner[key] = msg.sender;
        nameOf[msg.sender] = name;
        emit NameSet(msg.sender, name);
    }

    // ------------------------------------------------------------------ caller

    /// @notice Post a call. `up` and `moveBps` come encrypted with one input proof; the price feed, expiry and price
    ///         are public. Send the bond with the call: max(price, minBond).
    function post(
        address feed,
        uint64 expiry,
        uint128 price,
        externalEbool up,
        externalEuint16 moveBps,
        bytes calldata inputProof
    ) external payable returns (uint256 id) {
        if (!isFeed[feed]) revert UnknownFeed();
        if (expiry < block.timestamp + MIN_DURATION || expiry > block.timestamp + MAX_DURATION) revert BadExpiry();
        if (price == 0) revert ZeroPrice();
        uint128 bond = price > minBond ? price : minBond;
        if (msg.value != bond) revert WrongAmount(bond);
        uint64 until = runningUntil[msg.sender][feed];
        if (block.timestamp < until) revert CallRunning(until);

        ebool eUp = FHE.fromExternal(up, inputProof);
        euint16 eMove = FHE.max(FHE.fromExternal(moveBps, inputProof), MIN_MOVE_BPS);
        FHE.allowThis(eUp);
        FHE.allowThis(eMove);
        FHE.allow(eUp, msg.sender);
        FHE.allow(eMove, msg.sender);

        id = _calls.length;
        Call storage c = _calls.push();
        c.caller = msg.sender;
        c.feed = feed;
        c.postedAt = uint64(block.timestamp);
        c.expiry = expiry;
        c.price = price;
        c.bond = bond;
        c.up = eUp;
        c.moveBps = eMove;
        runningUntil[msg.sender][feed] = expiry;
        _records[msg.sender].posted += 1;
        emit Posted(id, msg.sender, feed, expiry, price, bond);
    }

    // ------------------------------------------------------------------ buyer

    /// @notice Pay the price in BNB and get the right to decrypt this call. Refunded in full if the call turns out wrong.
    function buy(uint256 id) external payable {
        Call storage c = _calls[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp >= c.expiry) revert Expired();
        if (msg.sender == c.caller) revert OwnCall();
        if (hasBought[id][msg.sender]) revert AlreadyBought();
        if (msg.value != c.price) revert WrongAmount(c.price);

        hasBought[id][msg.sender] = true;
        c.buyers += 1;
        FHE.allow(c.up, msg.sender);
        FHE.allow(c.moveBps, msg.sender);
        emit Bought(id, msg.sender);
    }

    /// @notice After a wrong or void call, send a buyer their payment back. Anyone may trigger it for any buyer.
    function refund(uint256 id, address buyer) external nonReentrant {
        Call storage c = _calls[id];
        if (c.status != Status.Wrong && c.status != Status.Void) revert NothingToRefund();
        if (!hasBought[id][buyer] || refunded[id][buyer]) revert NothingToRefund();
        refunded[id][buyer] = true;
        emit Refunded(id, buyer, c.price);
        _pay(buyer, c.price);
    }

    /// @notice Collect payments that could not be sent to you directly.
    function withdraw() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ------------------------------------------------------------------ settlement (anyone)

    /// @notice Touch counts: submit a Chainlink round from the call's window (after the entry round, up to expiry) that
    ///         is a new high or a new low since entry. The contract checks under encryption whether that price reached
    ///         the target and remembers it; nobody learns the answer until settlement. Open to anyone until
    ///         TOUCH_GRACE after expiry. The keeper submits every new high and every new low, so a submission says
    ///         nothing about the call's direction.
    function touch(uint256 id, uint80 entryRound, uint80 roundId) external {
        Call storage c = _calls[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp > uint256(c.expiry) + TOUCH_GRACE) revert TouchClosed();
        if (!_fixEntry(c, entryRound)) revert StaleEntry();

        (, int256 price, , uint256 at, ) = IAggregatorV3(c.feed).getRoundData(roundId);
        if (at <= c.entryAt || at > c.expiry || price <= 0) revert BadRound();
        if (price > c.high) c.high = price;
        else if (price < c.low) c.low = price;
        else revert NotNewExtreme();

        ebool hit = _reached(c, price);
        c.touched = c.touches == 0 ? hit : FHE.or(c.touched, hit);
        FHE.allowThis(c.touched);
        c.touches += 1;
        emit Touched(id, roundId, price);
    }

    /// @notice Step 1 after expiry. Pass the first Chainlink round after posting (entry) and the first round after
    ///         expiry (exit); both are checked to be exactly those rounds. The comparison runs on the encrypted call and
    ///         only its result is made publicly decryptable.
    function settle(uint256 id, uint80 entryRound, uint80 exitRound) external nonReentrant {
        Call storage c = _calls[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp <= uint256(c.expiry) + TOUCH_GRACE) revert TooEarly();

        if (!_fixEntry(c, entryRound)) {
            _void(id, c);
            return;
        }
        (int256 exit, uint256 exitAt) = _firstRoundAfter(c.feed, exitRound, c.expiry);
        if (exitAt > c.expiry + MAX_ROUND_DELAY || exit <= 0) {
            _void(id, c);
            return;
        }

        // Right if the target was reached at any submitted round in the window or at the first round after expiry.
        ebool atExit = _reached(c, exit);
        ebool right = c.touches == 0 ? atExit : FHE.or(c.touched, atExit);
        FHE.allowThis(right);
        FHE.makePubliclyDecryptable(right);
        // The call is over: its content stops being worth paying for, so it is opened up for everyone to check.
        FHE.makePubliclyDecryptable(c.up);
        FHE.makePubliclyDecryptable(c.moveBps);

        c.exitPrice = exit;
        c.right = right;
        c.status = Status.Settling;
        emit Settling(id, c.entryPrice, exit, right);
    }

    /// @notice Step 2: submit the decrypted result and the decrypted call (right, up, moveBps, in that order) with the
    ///         KMS proof. Pays the caller or burns the bond, and publishes the call so anyone can check the verdict.
    function finalize(uint256 id, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external nonReentrant {
        Call storage c = _calls[id];
        if (c.status != Status.Settling) revert NotSettling();
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = ebool.unwrap(c.right);
        handles[1] = ebool.unwrap(c.up);
        handles[2] = euint16.unwrap(c.moveBps);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);
        (bool isRight, bool up, uint16 moveBps) = abi.decode(abiEncodedCleartexts, (bool, bool, uint16));
        _storeReveal(id, c, up, moveBps);

        Record storage r = _records[c.caller];
        if (isRight) {
            c.status = Status.Right;
            r.right += 1;
            uint256 fees = uint256(c.price) * c.buyers;
            uint256 platformCut = (fees * PLATFORM_FEE_BPS) / 10_000;
            emit Resolved(id, Status.Right);
            if (platformCut > 0) _pay(treasury, platformCut);
            _pay(c.caller, uint256(c.bond) + fees - platformCut);
        } else {
            c.status = Status.Wrong;
            r.wrong += 1;
            emit Resolved(id, Status.Wrong);
            _pay(BURN_ADDRESS, c.bond);
        }
    }

    /// @notice Publish the content of a void call (up, moveBps, in that order) with the KMS proof.
    function reveal(uint256 id, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external {
        Call storage c = _calls[id];
        if (c.status != Status.Void) revert NotVoid();
        if (c.revealed) revert AlreadyRevealed();
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = ebool.unwrap(c.up);
        handles[1] = euint16.unwrap(c.moveBps);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);
        (bool up, uint16 moveBps) = abi.decode(abiEncodedCleartexts, (bool, uint16));
        _storeReveal(id, c, up, moveBps);
    }

    /// @notice If no price round arrived within MAX_ROUND_DELAY after expiry, void the call: everyone gets their money
    ///         back and the call does not count.
    function voidWithoutPrice(uint256 id) external nonReentrant {
        Call storage c = _calls[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp <= uint256(c.expiry) + MAX_ROUND_DELAY) revert NotExpired();
        (, , , uint256 latestAt, ) = IAggregatorV3(c.feed).latestRoundData();
        if (latestAt > c.expiry) revert PriceAvailable();
        _void(id, c);
    }

    // ------------------------------------------------------------------ views

    function callCount() external view returns (uint256) {
        return _calls.length;
    }

    function getCall(uint256 id) external view returns (Call memory) {
        return _calls[id];
    }

    function recordOf(address caller) external view returns (Record memory) {
        return _records[caller];
    }

    // ------------------------------------------------------------------ internal

    /// @dev Fixes the entry price once: the first round strictly after posting, within MAX_ROUND_DELAY and before
    ///      expiry. Returns false (and stores nothing) if that round is stale, so settlement can void the call.
    function _fixEntry(Call storage c, uint80 entryRound) private returns (bool) {
        if (c.entryAt != 0) return true;
        (int256 entry, uint256 entryAt) = _firstRoundAfter(c.feed, entryRound, c.postedAt);
        if (entryAt > c.postedAt + MAX_ROUND_DELAY || entryAt >= c.expiry || entry <= 0) return false;
        c.entryPrice = entry;
        c.entryAt = uint64(entryAt);
        c.high = entry;
        c.low = entry;
        return true;
    }

    /// @dev Encrypted "did this price reach the call's target from the entry price".
    function _reached(Call storage c, int256 price) private returns (ebool) {
        int256 entry = c.entryPrice;
        uint16 upMove = price > entry ? _bps(price - entry, entry) : 0;
        uint16 downMove = entry > price ? _bps(entry - price, entry) : 0;
        return FHE.select(c.up, FHE.le(c.moveBps, upMove), FHE.le(c.moveBps, downMove));
    }

    function _storeReveal(uint256 id, Call storage c, bool up, uint16 moveBps) private {
        c.revealed = true;
        c.revealedUp = up;
        c.revealedMoveBps = moveBps;
        emit Revealed(id, up, moveBps);
    }

    function _void(uint256 id, Call storage c) private {
        FHE.makePubliclyDecryptable(c.up);
        FHE.makePubliclyDecryptable(c.moveBps);
        c.status = Status.Void;
        _records[c.caller].voided += 1;
        emit Resolved(id, Status.Void);
        _pay(c.caller, c.bond);
    }

    /// @dev Sends BNB with a gas cap; if the recipient rejects it or runs out of gas, the amount is kept for withdraw(),
    ///      so a caller or buyer contract cannot block settlement or refunds for everyone else.
    function _pay(address to, uint256 amount) private {
        (bool ok, ) = payable(to).call{value: amount, gas: PAY_GAS}("");
        if (!ok) {
            owed[to] += amount;
            emit PaymentHeld(to, amount);
        }
    }

    /// @dev Validates a name and returns its uniqueness key (ASCII lowercased).
    function _nameKey(bytes memory b) private pure returns (bytes32) {
        if (b.length < MIN_NAME_BYTES || b.length > MAX_NAME_BYTES) revert BadName();
        bytes memory lower = new bytes(b.length);
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 ch = b[i];
            if (ch >= 0x41 && ch <= 0x5A) {
                lower[i] = bytes1(uint8(ch) + 32);
            } else if (
                (ch >= 0x61 && ch <= 0x7A) || (ch >= 0x30 && ch <= 0x39) || ch == 0x5F || ch == 0x2D || ch == 0x2E || ch >= 0x80
            ) {
                lower[i] = ch;
            } else {
                revert BadName();
            }
        }
        return keccak256(lower);
    }

    /// @dev Returns the answer of `roundId` after checking it is the first round updated strictly after `t`.
    function _firstRoundAfter(address feed, uint80 roundId, uint256 t) private view returns (int256, uint256) {
        (, int256 answer, , uint256 updatedAt, ) = IAggregatorV3(feed).getRoundData(roundId);
        if (updatedAt <= t) revert BadRound();
        // The first round of a phase has no predecessor in that phase; any other round's predecessor must be at or before t.
        if (uint64(roundId) > 1) {
            (, , , uint256 prevAt, ) = IAggregatorV3(feed).getRoundData(roundId - 1);
            if (prevAt > t) revert BadRound();
        }
        return (answer, updatedAt);
    }

    function _bps(int256 diff, int256 base) private pure returns (uint16) {
        uint256 v = (uint256(diff) * 10_000) / uint256(base);
        return v > type(uint16).max ? type(uint16).max : uint16(v);
    }
}
