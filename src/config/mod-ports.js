'use strict';

/**
 * Mods and plugins that players connect to on a port of their own, next to the
 * game port. The server's Advanced Docker Settings offer that port in one click
 * when the mod is there and no extra port leads to it (services/modPorts.js).
 *
 * To add one, check each value against the mod's own documentation and a real
 * jar name. Leave out mods that use the game port, and BlueMap, whose port the
 * panel's Live Map sets up itself.
 *
 * @typedef {object} ModPort
 * @property {string} id
 * @property {string} name      as its author writes it
 * @property {RegExp} jar       its server jars, and nobody's add-on for it
 * @property {number} port      its default port
 * @property {'tcp' | 'udp'} protocol
 * @property {string[]} configs its config file on mod and on plugin servers, below the server's folder
 * @property {string} portKey   the port in that .properties file; a negative number means the game port
 * @property {string} [hostKey] where that file can name another address or port for players
 */

/** @type {ModPort[]} */
module.exports = [
  {
    // https://modrepo.de/minecraft/voicechat/wiki/server_config
    // It sends players its own port number, so both numbers of the mapping are
    // the same unless voice_host names another port.
    id: 'simple-voice-chat',
    name: 'Simple Voice Chat',
    jar: /^voicechat-(?:(?:bukkit|fabric|forge|neoforge|quilt)-)?\d.*\.jar$/i,
    port: 24454,
    protocol: 'udp',
    configs: ['config/voicechat/voicechat-server.properties', 'plugins/voicechat/voicechat-server.properties'],
    portKey: 'port',
    hostKey: 'voice_host',
  },
];
