import { MikoAudioModule, type MikoAudioModuleOptions } from "./audio/MikoAudioModule.js";
import { MikoModuleKit } from "./core/MikoModuleKit.js";
import { DiscordJsGatewayBridge } from "./discord/DiscordJsGatewayBridge.js";
import { MikoLink, type MikoLinkOptions } from "./link/MikoLink.js";
import { defaultSourcePlugins } from "./plugins/PrefixSourcePlugin.js";
import type { MikoLogger } from "./types.js";

type DiscordClient = ConstructorParameters<typeof DiscordJsGatewayBridge>[0];

export type CreateMikoLinkOptions = Omit<MikoLinkOptions, "bridge"> & { client: DiscordClient };
export type CreateMikoModulesOptions = Omit<MikoAudioModuleOptions, "bridge"> & {
  client: DiscordClient;
  logger?: MikoLogger;
};

/** A `MikoLink` for a discord.js client. Create it before `client.login()`. */
export function createMikoLink({ client, ...options }: CreateMikoLinkOptions): MikoLink {
  return new MikoLink({ ...options, bridge: new DiscordJsGatewayBridge(client, options.logger) });
}

/** The audio part as a module with start and stop, for bots that manage several services that way. */
export function createMikoModules({
  client,
  logger,
  plugins = [],
  ...options
}: CreateMikoModulesOptions): MikoModuleKit {
  const kit = new MikoModuleKit({ logger });
  kit.register(
    new MikoAudioModule({
      ...options,
      bridge: new DiscordJsGatewayBridge(client, logger),
      plugins: [...defaultSourcePlugins(), ...plugins],
      defaultSearchEngine: options.defaultSearchEngine ?? "deezer",
    }),
  );
  return kit;
}
