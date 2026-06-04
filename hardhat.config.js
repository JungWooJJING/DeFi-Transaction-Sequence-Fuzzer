require("@nomicfoundation/hardhat-toolbox");

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200
      }
    }
  },
  networks: {
    hardhat: {
      chainId: 31337,
      // Replays target pre-2024 mainnet state; cancun avoids the EIP-7825
      // per-transaction gas cap that blocks high-gas historical exploit txs.
      hardfork: "cancun",
      blockGasLimit: 60000000
    }
  }
};
