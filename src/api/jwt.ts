import { jwtVerify } from "jose";

const JWT_PRIVATEKEY = process.env.JWT_PRIVATEKEY;

export async function verifyJWT(token: string): Promise<string | undefined> {
  if (!JWT_PRIVATEKEY || JWT_PRIVATEKEY.trim() === "") {
    console.error("verifyJWT - JWT_PRIVATEKEY is not configured");
    return undefined;
  }
  if (typeof token !== "string" || token.length === 0) {
    console.error("verifyJWT - Missing or empty token");
    return undefined;
  }
  try {
    const result = await jwtVerify(
      token,
      new TextEncoder().encode(JWT_PRIVATEKEY),
      { algorithms: ["HS256"] }
    );
    if (
      result?.payload?.id &&
      typeof result.payload.id === "string" &&
      result.payload.id !== ""
    )
      return result.payload.id;
    else {
      console.error("verifyJWT - Wrong token payload");
      return undefined;
    }
  } catch (error: any) {
    console.error("verifyJWT catch - Invalid token:", error?.code ?? error?.message ?? "unknown");
    return undefined;
  }
}
