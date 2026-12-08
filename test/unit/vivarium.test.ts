import { describe, expect, it } from "vitest";
import {
  BINARY_ENV,
  DEFAULT_PORT,
  findBinary,
  happyviewEnv,
  PORT_ENV,
  port,
  type Vivarium,
} from "../../src/project/network/vivarium.ts";

const net = { url: "http://localhost:2580", dataDir: "/p/.happyview/vivarium/network" } as Vivarium;

describe("vivarium", () => {
  it("points HappyView at the one port for PLC, relay and Jetstream", () => {
    const env = Object.fromEntries(happyviewEnv(net, "/p", "did:plc:abc"));
    expect(env).toEqual({
      PLC_URL: "http://localhost:2580",
      RELAY_URL: "http://localhost:2580",
      JETSTREAM_URL: "ws://localhost:2580/subscribe",
      SUPERADMIN_DID: "did:plc:abc",
      DATABASE_URL: "sqlite:///p/.happyview/vivarium/happyview.db?mode=rwc",
    });
  });

  it("takes its port from the environment, defaulting to vivarium's own", () => {
    expect(port({})).toBe(DEFAULT_PORT);
    expect(port({ [PORT_ENV]: "3580" })).toBe(3580);
    expect(() => port({ [PORT_ENV]: "nope" })).toThrow(PORT_ENV);
  });

  it("names how to install vivarium when it cannot find it", () => {
    expect(() => findBinary({ PATH: "", [BINARY_ENV]: "" })).toThrow("@vivarium-dev/cli");
    expect(() => findBinary({ [BINARY_ENV]: "/no/such/vivarium" })).toThrow(BINARY_ENV);
  });
});
