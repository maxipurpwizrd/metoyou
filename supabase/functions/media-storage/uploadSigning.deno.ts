import { S3Client } from "npm:@aws-sdk/client-s3@3.750.0";
import { createSignedPutUrl } from "./uploadSigning.ts";

Deno.test("presigned PUT requires the signed no-overwrite header", async () => {
  const client = new S3Client({
    endpoint: "https://account.r2.cloudflarestorage.com",
    region: "auto",
    forcePathStyle: true,
    credentials: {
      accessKeyId: "validation-only",
      secretAccessKey: "validation-only",
    },
  });
  try {
    const result = await createSignedPutUrl({
      client,
      bucket: "validation-bucket",
      key: "owner/post-image/123e4567-e89b-42d3-a456-426614174000.jpg",
      contentType: "image/jpeg",
      contentLength: 512,
      cacheControl: "public, max-age=31536000, immutable",
      expiresIn: 300,
    });
    const signedHeaders = new URL(result.uploadUrl)
      .searchParams.get("X-Amz-SignedHeaders")
      ?.split(";") ?? [];
    for (const header of ["content-length", "content-type", "if-none-match"]) {
      if (!signedHeaders.includes(header)) {
        throw new Error(`The presigned PUT does not sign ${header}.`);
      }
    }
    if (
      result.requiredHeaders["If-None-Match"] !== "*" ||
      result.requiredHeaders["Content-Type"] !== "image/jpeg"
    ) {
      throw new Error("The client-required upload headers are incomplete.");
    }
  } finally {
    client.destroy();
  }
});
