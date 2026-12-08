import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_ID, CLIENT_ID_IDE, combosFor, exchangeToken, queryPoints, renewHint, type TraeCred } from "../src/tasks/trae";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeCred(over: Partial<TraeCred> = {}): TraeCred {
  return {
    token: "old-token",
    device_id: "3124144411302617",
    user_id: "1",
    refresh_token: "rt.old",
    device_key_pem: "",
    device_pub_pem: "",
    machine_id: "m",
    expires_ms: 0,
    refresh_expires_ms: 0,
    base: "old-token",
    client_id: "",
    platform_code: "",
    kv_error: "",
    ...over,
  };
}

async function generateKeyPems(): Promise<[string, string]> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const wrap = (body: string, head: string) => `-----BEGIN ${head}-----\n${body}\n-----END ${head}-----`;
  return [wrap(b64(pkcs8), "PRIVATE KEY"), wrap(b64(spki), "PUBLIC KEY")];
}

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const okResult = {
  ResponseMetadata: {},
  Result: { Token: "new-token", RefreshToken: "rt.new", TokenExpireAt: "1799999999999", RefreshExpireAt: "1899999999999" },
};
const err10101 = { ResponseMetadata: { Error: { Code: "10101", Message: "无效参数：{__Message.field}" } } };

describe("combosFor（ClientID × PlatformCode 组合链）", () => {
  it("默认顺序：新 IDE → 旧 IDE → SOLO", () => {
    expect(combosFor(makeCred())).toEqual([
      [CLIENT_ID_IDE, "IDE_PC"],
      [CLIENT_ID, "IDE_PC"],
      [CLIENT_ID, "SOLO_PC"],
    ]);
  });

  it("KV 记录了上次成功的组合时排到最前", () => {
    const c = makeCred({ client_id: CLIENT_ID, platform_code: "SOLO_PC" });
    const combos = combosFor(c);
    expect(combos[0]).toEqual([CLIENT_ID, "SOLO_PC"]);
    expect(combos).toHaveLength(3);
    expect(new Set(combos.map((x) => x.join("|"))).size).toBe(3);
  });

  it("KV 记录的组合就是默认第一个时顺序不变", () => {
    const c = makeCred({ client_id: CLIENT_ID_IDE, platform_code: "IDE_PC" });
    expect(combosFor(c)[0]).toEqual([CLIENT_ID_IDE, "IDE_PC"]);
  });
});

describe("renewHint（错误码人话提示）", () => {
  it("10101 / 20403 / 20101 各有提示，其他为空", () => {
    expect(renewHint("10101")).toContain("不匹配");
    expect(renewHint("20403")).toContain("同一台机器");
    expect(renewHint("20101")).toContain("轮换");
    expect(renewHint("99999")).toBe("");
    expect(renewHint("")).toBe("");
  });
});

describe("queryPoints（积分查询，2026-12 接口改为顶层 total_balance）", () => {
  const newShape = {
    // 2026-12-08 线上实测的完整字段（节选无关项）
    balance_summary: [{ source: 1, total_balance: 1757.18 }],
    is_credits_billing: true,
    total_balance: 1757.18,
    usage_summary: { consumed_amount: 642.82, consumption_ratio: 0.2678, total_amount: 2400 },
    user_entitlement_pack_list: [{ display_desc: "免费", entitlement_base_info: { quota: { enable_solo_agent: true } } }],
  };
  const oldShape = {
    data: {
      user_entitlement_pack_list: [
        { entitlement_base_info: { quota: { credits_limit: 1500 } }, usage: { credits_amount: 300 } },
        { entitlement_base_info: { quota: { credits_limit: 500 } }, usage: { credits_amount: 500 } },
        { entitlement_base_info: { quota: { credits_limit: 0 } }, usage: { credits_amount: 99 } },
      ],
    },
  };

  it("新版结构：直接读顶层 total_balance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(200, newShape)));
    await expect(queryPoints("t", "d")).resolves.toBe(1757.18);
  });

  it("新版结构缺顶层 total_balance 时回退到 balance_summary[0]", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(200, { balance_summary: [{ source: 1, total_balance: 42.5 }] })));
    await expect(queryPoints("t", "d")).resolves.toBe(42.5);
  });

  it("旧版结构：逐包 credits_limit - credits_amount，limit 为 0 的包不计入", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(200, oldShape)));
    await expect(queryPoints("t", "d")).resolves.toBe(1200);
  });

  it("结构对不上返回 null，不抛异常", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(200, { foo: "bar" })));
    await expect(queryPoints("t", "d")).resolves.toBeNull();
  });
});

describe("exchangeToken（组合链回退）", () => {
  it("第一组被 10101 拒后换下一组成功，并带回所用的 ClientID/PlatformCode", async () => {
    const [priv, pub] = await generateKeyPems();
    const c = makeCred({ device_key_pem: priv, device_pub_pem: pub });
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        seen.push(`${body.ClientID}|${body.DeviceInfo.PlatformCode}`);
        return jsonRes(400, seen.length === 1 ? err10101 : okResult);
      }),
    );
    const [ok, fields, err] = await exchangeToken(c, "1.107.1");
    expect(ok).toBe(true);
    expect(err).toBe("");
    expect(fields.token).toBe("new-token");
    expect(fields.refresh_token).toBe("rt.new");
    expect(fields.client_id).toBe(CLIENT_ID);
    expect(fields.platform_code).toBe("IDE_PC");
    expect(seen).toEqual([`${CLIENT_ID_IDE}|IDE_PC`, `${CLIENT_ID}|IDE_PC`]);
  });

  it("非 10101/20403 错误不回退，直接失败", async () => {
    const [priv, pub] = await generateKeyPems();
    const c = makeCred({ device_key_pem: priv, device_pub_pem: pub });
    const fetchMock = vi.fn(async () =>
      jsonRes(400, { ResponseMetadata: { Error: { Code: "20405", Message: "Device proof required" } } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const [ok, , err] = await exchangeToken(c, "1.107.1");
    expect(ok).toBe(false);
    expect(err).toContain("20405");
    expect(err).not.toContain("不匹配");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("全部组合都被 10101 拒时失败并附人话提示", async () => {
    const [priv, pub] = await generateKeyPems();
    const c = makeCred({ device_key_pem: priv, device_pub_pem: pub });
    const fetchMock = vi.fn(async () => jsonRes(400, err10101));
    vi.stubGlobal("fetch", fetchMock);
    const [ok, , err] = await exchangeToken(c, "1.107.1");
    expect(ok).toBe(false);
    expect(err).toContain("10101");
    expect(err).toContain("重新登录");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("缺续期材料时直接失败，不发请求", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const [ok, , err] = await exchangeToken(makeCred(), "1.107.1");
    expect(ok).toBe(false);
    expect(err).toContain("缺少 refreshToken");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
