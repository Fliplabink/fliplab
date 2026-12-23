// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {FlowsTest} from "../integration/Flows.t.sol";

/// Runs every integration flow with a token that the launchpad really deployed on Robinhood Chain as the settlement
/// token. Only when RH_RPC_MAINNET is set; state changes stay in the local fork.
/// LAUNCHED_TOKEN and LAUNCHED_TOKEN_HOLDER select another token and the address holding its supply (its curve, or the pool manager).
contract LaunchedTokenForkTest is FlowsTest {
    address private constant SAMPLE_TOKEN = 0x744CA7731d7B338Fc94254c0dfe29AAde9D90e4a;
    address private constant SAMPLE_CURVE = 0x88FcbADbDbfc0730e9f7f55af83CF81e707C7Bf6;

    function setUp() public override {
        string memory url = vm.envOr("RH_RPC_MAINNET", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url); // only to ask for the head
        // Public RPC nodes behind one URL disagree about the newest block, so read from slightly behind it.
        uint256 behind = vm.envOr("FORK_BLOCKS_BEHIND", uint256(200));
        vm.createSelectFork(url, _head() - behind);
        super.setUp();
    }

    function _existingToken() internal override returns (address t) {
        t = vm.envOr("LAUNCHED_TOKEN", SAMPLE_TOKEN);
        address holder = vm.envOr("LAUNCHED_TOKEN_HOLDER", SAMPLE_CURVE);
        IERC20Metadata m = IERC20Metadata(t);
        assertEq(m.decimals(), 18);
        uint256 held = m.balanceOf(holder);
        // A curve or pool holds the whole supply at first and less after every purchase.
        assertGe(held, m.totalSupply() / 100, "pick the address that holds most of the supply");
        // The curve may reject arbitrary recipients only through its own code; the token itself is what is tested here.
        vm.prank(holder);
        assertTrue(m.transfer(address(this), held));
        assertEq(m.balanceOf(address(this)), held, "transfer takes a cut");
        assertEq(m.balanceOf(holder), 0);
        // The flows need most of the supply in one hand. What buyers already took is written into the token's storage; every
        // transfer in the flows still runs the token's own code.
        uint256 needed = (m.totalSupply() * 9) / 10;
        if (held < needed) deal(t, address(this), needed);
    }

    function _head() private returns (uint256 n) {
        bytes memory raw = vm.rpc("eth_blockNumber", "[]");
        for (uint256 i; i < raw.length; ++i) {
            n = (n << 8) | uint8(raw[i]);
        }
    }
}
