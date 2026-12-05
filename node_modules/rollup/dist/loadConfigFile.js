/*
  @license
	Rollup.js v4.69.3
	Wed, 02 Dec 2026 10:22:16 GMT - commit b4643d92d33161c5b3cf09f329c8c7e8351178fc

	https://github.com/rollup/rollup

	Released under the MIT License.
*/
'use strict';

Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

const setEnvironment = require('./shared/setEnvironment.js');
require('node:crypto');
require('node:fs/promises');
require('node:module');
require('node:path');
require('node:process');
require('node:url');
require('./shared/rollup.js');
require('./shared/parseAst.js');
require('./native.js');
require('path');
require('node:perf_hooks');
require('./getLogFilter.js');

const loadConfigFile = async (fileName, commandOptions = {}, watchMode = false) => {
    setEnvironment.setEnvironment(commandOptions.environment);
    return setEnvironment.loadConfigFile(fileName, commandOptions, watchMode);
};

exports.loadConfigFile = loadConfigFile;
//# sourceMappingURL=loadConfigFile.js.map
