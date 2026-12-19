import type { KarakuriPlugin } from "@karakuri/plugin-sdk";
import { parseSettings, SETTING_FIELDS } from "./settings.js";
import { createToolDriver } from "./tools.js";

const plugin: KarakuriPlugin = {
  setup(ctx) {
    ctx.registerSettings({
      fields: SETTING_FIELDS,
      parse: (raw) => parseSettings(raw, (m) => ctx.helpers.invalid(m)),
    });

    ctx.registerToolDriver(
      createToolDriver({
        settings: () => ctx.settings.get(),
        keys: async () => ({
          google: (await ctx.settings.secret("google_maps_api_key"))?.trim() || undefined,
          navitime: (await ctx.settings.secret("navitime_api_key"))?.trim() || undefined,
        }),
        kv: ctx.storage.kv,
        invalid: (m) => ctx.helpers.invalid(m),
      }),
    );
  },
};

export default plugin;
