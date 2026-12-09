import {
  PutObjectCommand,
  type S3Client,
} from "npm:@aws-sdk/client-s3@3.750.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.750.0";

export const NO_OVERWRITE_HEADER = "If-None-Match";
export const NO_OVERWRITE_VALUE = "*";

export async function createSignedPutUrl(input: {
  client: S3Client;
  bucket: string;
  key: string;
  contentType: string;
  contentLength: number;
  cacheControl: string;
  expiresIn: number;
}) {
  const uploadUrl = await getSignedUrl(
    input.client,
    new PutObjectCommand({
      Bucket: input.bucket,
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.contentLength,
      CacheControl: input.cacheControl,
      IfNoneMatch: NO_OVERWRITE_VALUE,
    }),
    {
      expiresIn: input.expiresIn,
      signableHeaders: new Set([
        "content-length",
        "content-type",
        "if-none-match",
      ]),
    },
  );
  return {
    uploadUrl,
    requiredHeaders: {
      "Content-Type": input.contentType,
      [NO_OVERWRITE_HEADER]: NO_OVERWRITE_VALUE,
    },
  };
}
