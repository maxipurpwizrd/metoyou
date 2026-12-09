import { mapIncomingNativeUrl } from "../src/native/lib/deepLinks";

export function redirectSystemPath({ path }: { path: string | null }) {
  return mapIncomingNativeUrl(path);
}
