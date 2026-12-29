import { accountRegistryMoveCalls, getAccountConfig } from "@mysten/deepbook-v3/account";
import { MAINNET_CONFIG } from "@mysten/deepbook-v3/predict";

const account = getAccountConfig("mainnet");
const keyPackage = { package: account.accountPackageId };

// Cards and server-side validators consume these public mainnet values.
export const predictDeployment = {
  accountRegistry: account.accountRegistry,
  wrapperKeyType: accountRegistryMoveCalls.AccountWrapperKey.typeTag(keyPackage),
  accountKeyType: accountRegistryMoveCalls.AccountKey.typeTag(keyPackage),
  quoteCoinType: MAINNET_CONFIG.quoteCoinType,
  quoteCoinDecimals: MAINNET_CONFIG.units.quoteCoinDecimals
};
