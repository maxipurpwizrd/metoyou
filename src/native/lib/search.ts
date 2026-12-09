import { searchNativePublicProfiles } from "./profile";

export type NativeSearchUser = {
  id: string;
  username: string;
  profile_pic: string | null;
};

export async function searchNativeUsersByUsername(query: string): Promise<NativeSearchUser[]> {
  return searchNativePublicProfiles(query);
}
