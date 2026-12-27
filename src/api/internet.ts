export async function checkInternet() {
  try {
    const response = await fetch(
      "https://ipfs.io/ipfs/QmWMYpasm5FZriTQsiJdNjyJnbyMAn4mRCoboga6EVdGeu",
      {
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!response.ok) {
      console.log(
        `ERROR: no internet connection (${response.status} ${response.statusText})`
      );
      return;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const data = contentType.includes("application/json")
      ? await response.json()
      : await response.text();
    if (data !== undefined && data !== "") console.log(data);
    else console.log("ERROR: no internet connection");
  } catch (error: any) {
    console.log(
      "ERROR: no internet connection",
      error?.message ?? String(error)
    );
  }
}
