# UNNAMED Contracts

Smart contracts and circuits for UNNAMED, a privacy trading protocol on BNB
Smart Chain (BSC). Prices are public. Positions are not.

UNNAMED 合约与电路：BNB Smart Chain（BSC）上的隐私交易协议。
价格公开，持仓无名。

## Mainnet deployments / 主网合约地址

| Contract / 合约 | Address / 地址 |
| --- | --- |
| ShieldRouter (privacy pool / 隐私池) | `0x26C032BDa064b5a96b21bd3dB29266119adFB253` |
| Privacy curve launchpad / 隐私曲线发射台 | `0x790AC79eEAC20Ba796f5D660261F895E47565a82` |
| Flap presale / flap 认购 | `0x9B4836747C6ce8d094517561675BAbB2690a452f` |
| UNN token / UNN 代币 | `0x3bd96570693f73d3e19a14a42f1a0763d6787777` |

## Layout / 目录结构

```
contracts/
  privacy/         ShieldRouter privacy pool, DEX adapters, flap presale,
                   buyback vault, Groth16 verifiers, mocks and tests
  privacy-curve/   Privacy curve launchpad (own curve), buyback vault, tests
circuits/          Circom circuits (spend / withdraw, multi-note)
scripts/           Deploy, relayer, custody and self-test scripts (reference)
foundry.toml       Foundry profiles: default (privacy) and privacy-curve
```

The two contract sets contain same-named files (for example `Launchpad.sol`),
so they build under separate Foundry profiles instead of one flat tree.

两套合约有同名文件（如 `Launchpad.sol`），因此用两个 Foundry profile
分别构建，不平铺在同一目录。

- `contracts/privacy/ShieldRouter.sol` — note-based privacy pool. Deposit BNB,
  trade any BSC token through registered DEX channels, withdraw to any
  address. Holdings and PnL stay private; single-trade amount and time are
  public on-chain.
- `contracts/privacy/Adapters.sol` — PancakeSwap V2/V3, flap Portal and
  multi-hop channel adapters.
- `contracts/privacy/FlapPresale.sol` — privacy presale that collects in the
  pool, then creates and buys on flap.
- `contracts/privacy-curve/Launchpad.sol` — privacy curve launchpad with
  creator tax / dividend vaults and graduation to a PancakeSwap pool.
- `circuits/` — Groth16 circuits for spending and withdrawing notes.

- `contracts/privacy/ShieldRouter.sol` — 票据制隐私池。存入 BNB，通过已注册的
  DEX 通道买卖任意 BSC 代币，提现到任意地址。持仓与盈亏不公开；单笔金额与
  时间在链上公开。
- `contracts/privacy/Adapters.sol` — PancakeSwap V2/V3、flap Portal 与多跳
  通道适配器。
- `contracts/privacy/FlapPresale.sol` — 隐私认购：在池内募集，随后在 flap
  创建并买入。
- `contracts/privacy-curve/Launchpad.sol` — 隐私曲线发射台，含创建者税 /
  分红金库与毕业到 PancakeSwap 池子。
- `circuits/` — 花费与提现票据的 Groth16 电路。

## Build and test / 构建与测试

Requires [Foundry](https://book.getfoundry.sh/) and Node.js.

需要 [Foundry](https://book.getfoundry.sh/) 与 Node.js。

```bash
npm install

# privacy protocol + flap presale / 隐私协议 + flap 认购
forge build
forge test -vv

# privacy curve launchpad / 隐私曲线发射台
FOUNDRY_PROFILE=privacy-curve forge build
FOUNDRY_PROFILE=privacy-curve forge test -vv
```

Circuit build artifacts (`.zkey`, `.wasm`, `.r1cs`) are not committed.
Regenerate them with `npm run setup:circuits` (needs `circom`,
`snarkjs` and a pot15 Powers of Tau file at `$PTAU`). A fresh setup produces new proving keys; it does not reproduce
the deployed verifier parameters.

电路构建产物（`.zkey`、`.wasm`、`.r1cs`）不入库。用
`npm run setup:circuits` 重新生成（需要 `circom`、`snarkjs`，以及
`$PTAU` 指向的 pot15 Powers of Tau 文件）。
重新 setup 会产生新的证明密钥，不会复现已部署的验证参数。

## Scripts / 脚本

`scripts/` holds the deploy, relayer, custody and self-test scripts used
with these contracts. They are reference material: several expect local
environment files (`.env.testnet`, `.env.mainnet-deployer` or
`$DEPLOYER_ENV_FILE`), local deployment records (`deployments.*.json`) or
`$SHIELD_CORE_PATH`, none of which are included in this repository. Keys are
read from the environment or local files only — never commit them; see
`.gitignore`.

`scripts/` 是配合这些合约使用的部署、中继、托管与自测脚本，仅供参考：
其中一些需要本地环境文件（`.env.testnet`、`.env.mainnet-deployer` 或
`$DEPLOYER_ENV_FILE`）、本地部署记录（`deployments.*.json`）或
`$SHIELD_CORE_PATH`，这些都不在本仓库内。密钥只从环境变量或本地文件读取，
切勿提交，见 `.gitignore`。

## License / 许可证

MIT, see [LICENSE](LICENSE). Exception: the generated Groth16 verifier
contracts (`contracts/privacy/VerifierSpendMulti.sol` and
`contracts/privacy/VerifierWithdrawMulti.sol`) carry their original
GPL-3.0 header from snarkJS and remain under that license.

MIT，见 [LICENSE](LICENSE)。例外：生成的 Groth16 验证合约
（`contracts/privacy/VerifierSpendMulti.sol` 与
`contracts/privacy/VerifierWithdrawMulti.sol`）保留 snarkJS 的原始
GPL-3.0 头，仍按该许可证授权。

## Update 2026-12-28

Synced with BSC/X Layer mainnet: X Layer ShieldRouter + adapters (V2/V3/V4/flap/multi-hop), FlapPresale v2, UniswapV3Adapter, PQLaunchAuthorizer (ML-DSA-65 signed launch, Hooke precompile, fail-closed until mainnet activation), UNN buyback-burn vault. Unaudited; single-party test trusted setup.
