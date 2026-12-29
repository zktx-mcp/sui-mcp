import { bcs } from "@mysten/sui/bcs";
import { deriveObjectID } from "@mysten/sui/utils";
import { predictDeployment } from "./predictDeployment.js";

export function predictAccountIdentity(account: string) {
  // Both registry keys have one positional Move address as their entire BCS payload.
  const owner = bcs.Address.serialize(account).toBytes();
  const { accountRegistry, wrapperKeyType, accountKeyType } = predictDeployment;
  return {
    account,
    wrapperId: deriveObjectID(accountRegistry, wrapperKeyType, owner),
    accountId: deriveObjectID(accountRegistry, accountKeyType, owner)
  };
}
