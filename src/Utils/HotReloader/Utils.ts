import { ReplicatedStorage, ScriptEditorService } from "@rbxts/services";

import type { Environment } from "./Environment";

let runtimeLibModule: ModuleScript | undefined;

interface RbxtsRuntime extends Record<string, unknown> {
	import: (context: ModuleScript, module: Instance, ...path: string[]) => unknown;
}

function ResolveImport(module: Instance, path: string[]) {
	let resolved = module;
	for (const segment of path) {
		resolved = resolved.WaitForChild(segment);
	}

	if (!resolved.IsA("ModuleScript")) {
		error(`Failed to import! Expected ModuleScript, got ${resolved.ClassName}`, 2);
	}

	return resolved;
}

function FindPackageRoot(instance: Instance) {
	let current = instance;
	while (current.Parent !== undefined) {
		const parent = current.Parent;
		if (parent.Name === "node_modules" || parent.Parent?.Name === "node_modules") {
			return current;
		}
		current = parent;
	}
}

function ShouldUseGameRuntime(context: ModuleScript, module: ModuleScript) {
	const packageRoot = FindPackageRoot(module);
	return packageRoot !== undefined && packageRoot !== FindPackageRoot(context);
}

function GetEnvironmentRuntime(environment: Environment): RbxtsRuntime | undefined {
	if (runtimeLibModule === undefined) return;
	return (environment.Shared as Record<never, unknown>)[runtimeLibModule as never] as RbxtsRuntime | undefined;
}

function CreateEnvironmentRuntime(gameRuntime: RbxtsRuntime, environment: Environment): RbxtsRuntime {
	return setmetatable(
		{
			import: (context: ModuleScript, module: Instance, ...path: string[]) => {
				const dependency = ResolveImport(module, path);
				if (ShouldUseGameRuntime(context, dependency)) {
					return gameRuntime.import(context, dependency);
				}

				return environment.LoadDependency(dependency).expect();
			}
		},
		{ __index: gameRuntime }
	) as RbxtsRuntime;
}

/**
 * Replaces the environment of a loadstring'ed function
 * @param virtualModule function result of loadstring()
 * @param module module that was loaded with loadstring()
 * @param environment Environment handler object
 */
export function SetEnvironment(virtualModule: Callback, module: ModuleScript, environment: Environment) {
	const globals = {
		require: (dependency: ModuleScript | string) => {
			let resolved: ModuleScript | undefined = undefined;
			const depType = typeOf(dependency);
			if (typeIs(dependency, "string")) {
				const stringResolved = ResolveStringPath(module, dependency, environment);
				if (stringResolved === undefined) {
					error(`Could not resolve require ${dependency} in ${module}`, 2);
				}
				if (!stringResolved.IsA("ModuleScript")) {
					error(`Resolved dependency ${dependency} is not a ModuleScript`, 2);
				}
				resolved = stringResolved;
			} else if (depType === "Instance") {
				if (dependency.IsA("ModuleScript")) {
					if (dependency === module) {
						error(`Circular dependency detected: ${module}`, 2);
					}
					resolved = dependency;
				} else {
					error(`Dependency ${dependency} is not a ModuleScript`, 2);
				}
			}
			if (resolved === undefined) {
				error(`Could not resolve require ${dependency} in ${module}`, 2);
			}
			if (resolved.Name === ".config") {
				error(
					`Cannot require ${resolved.GetFullName()}: .config modules are configuration scripts and cannot be required directly`,
					2
				);
			}

			if (runtimeLibModule !== undefined && resolved === runtimeLibModule) {
				return GetEnvironmentRuntime(environment);
			}

			return environment.LoadDependency(resolved).expect();
		},
		script: module,
		_G: environment.Shared
	};
	const env = getfenv();
	const injection = environment.GetGlobalInjection();
	const index = injection ? setmetatable(injection, { __index: env }) : env;

	const newEnvironment = setmetatable(globals, {
		__index: index //defaults any global variables to the current global environment
	});
	setfenv(virtualModule, newEnvironment);
}

export function InjectRbxtsRuntime(module: ModuleScript, environment: Environment) {
	const rbxtsInclude = ReplicatedStorage.FindFirstChild("rbxts_include") as Folder | undefined;
	if (rbxtsInclude === undefined) return;

	runtimeLibModule = rbxtsInclude.FindFirstChild("RuntimeLib") as ModuleScript | undefined;
	if (runtimeLibModule === undefined) return;

	const gameRuntime = require(runtimeLibModule) as RbxtsRuntime;
	let environmentRuntime = GetEnvironmentRuntime(environment);
	if (environmentRuntime === undefined) {
		environmentRuntime = CreateEnvironmentRuntime(gameRuntime, environment);
		(environment.Shared as Record<never, unknown>)[runtimeLibModule as never] = environmentRuntime as never;
	}

	// Give the story the game's TS runtime
	(environment.Shared as Record<never, unknown>)[module as never] = environmentRuntime as never;
}

/**
 * Requires a module by using loadstring, this also replaces the _G table and the function "require()"
 * @param module the module to laod
 * @param environment Environment handler object
 */
export async function LoadVirtualModule(module: ModuleScript, environment: Environment) {
	const [virtualModule, err] = loadstring(ScriptEditorService.GetEditorSource(module), module.GetFullName());

	if (virtualModule === undefined) {
		throw err;
	}

	SetEnvironment(virtualModule, module, environment);
	InjectRbxtsRuntime(module, environment);

	const [sucess, result] = pcall(virtualModule);
	if (sucess) {
		return result as unknown;
	} else {
		throw result;
	}
}

/**
 * Whether the engine accepts an alias name: ASCII letters, digits, "_", "-" and ".", with one "@" allowed at the start,
 * and not "", "." or ".."
 * @param name the alias name, as the .config module writes it
 */
function IsValidAliasName(name: string) {
	if (name === "" || name === "." || name === "..") return false;
	return name.match("^@?[%w_%.%-]*$")[0] !== undefined;
}

/**
 * Whether the engine reserves an alias name: anything starting with "rbx" or "roblox", which it refuses to resolve
 * however a .config defines it. "@rbx" is the engine's own built-in library namespace
 * @param name the alias name, without the @, in lowercase
 */
function IsReservedAliasName(name: string) {
	return name.sub(1, 3) === "rbx" || name.sub(1, 6) === "roblox";
}

/**
 * The globals a .config module runs with, as in the engine: Luau's own, without Roblox's, read-only.
 * `os` and `debug` keep only what the engine keeps, `print` prints nothing, and `typeof` names a vector "vector"
 */
const CONFIG_ENVIRONMENT = (() => {
	const globals = getfenv() as unknown as Record<string, unknown>;
	const luaType = globals.type as (value: unknown) => string;

	const environment: Record<string, unknown> = {
		os: table.freeze({ clock: os.clock, date: os.date, difftime: os.difftime, time: os.time }),
		debug: table.freeze({ info: debug.info, traceback: debug.traceback }),
		print: () => {},
		typeof: (value: unknown) => (luaType(value) === "vector" ? "vector" : typeOf(value))
	};
	// prettier-ignore
	const names = [
		"_VERSION", "assert", "bit32", "buffer", "coroutine", "error", "gcinfo", "getfenv", "getmetatable", "ipairs",
		"math", "newproxy", "next", "pairs", "pcall", "rawequal", "rawget", "rawlen", "rawset", "select", "setfenv",
		"setmetatable", "string", "table", "tonumber", "tostring", "type", "unpack", "utf8", "vector", "xpcall"
	];
	for (const name of names) {
		environment[name] = globals[name];
	}
	environment._G = environment;

	return table.freeze(environment);
})();

export type ConfigAliases = ReadonlyMap<string, false | string>;
const NO_ALIASES: ConfigAliases = new Map();

/**
 * Reads the aliases a .config module defines, keyed by their lowercase name. A name defined more than once in
 * different case maps to false: the engine picks one of them by no rule that can be matched here
 * @param config the .config module
 * @returns the aliases, none when the module doesn't return a valid config, which the engine skips too
 */
export function ReadConfigAliases(config: ModuleScript): ConfigAliases {
	const [chunk] = loadstring(ScriptEditorService.GetEditorSource(config), config.GetFullName());
	if (chunk === undefined) return NO_ALIASES;

	// the engine runs a .config on a thread of its own, and a yield ends it
	setfenv(chunk, CONFIG_ENVIRONMENT);
	const thread = coroutine.create(chunk);
	const [success, result] = coroutine.resume(thread);
	if (!success || coroutine.status(thread) !== "dead" || !typeIs(result, "table")) return NO_ALIASES;

	const luau = (result as { luau?: unknown }).luau;
	if (!typeIs(luau, "table")) return NO_ALIASES;

	const aliases = (luau as { aliases?: unknown }).aliases;
	if (!typeIs(aliases, "table")) return NO_ALIASES;

	const resolved = new Map<string, false | string>();
	for (const [name, value] of pairs(aliases as Map<unknown, unknown>)) {
		if (!typeIs(name, "string") || !typeIs(value, "string") || !IsValidAliasName(name)) return NO_ALIASES;

		const key = name.lower();
		resolved.set(key, resolved.has(key) ? false : value);
	}
	return resolved;
}

/**
 * Walks the parts of a path: "" and "." stay, ".." goes to the parent, anything else to the child of that name
 * @param current the instance the path starts at
 * @param parts the path split at "/"
 * @param start index of the first part to walk
 */
function WalkPath(current: Instance, parts: string[], start: number) {
	for (let i = start; i < parts.size(); i++) {
		const part = parts[i];

		if (part === "" || part === ".") {
			// do nothing
		} else if (part === "..") {
			const parent = current.Parent;
			if (parent === undefined) error(`No parent found in: ${current}`, 2);
			current = parent;
		} else {
			const child = current.FindFirstChild(part);
			if (child === undefined) error(`Unknown script ${part} in: ${current}`, 2);
			current = child;
		}
	}

	return current;
}

/**
 * Resolves the path of an alias: "./" and "../" start at the .config module's parent, "@game" at the DataModel,
 * and another alias is looked up in the .config modules above this one
 * @param config the .config module that defines the alias
 * @param alias the alias name, in lowercase
 * @param value the path the alias points at
 * @param environment Environment handler object
 */
function ResolveAliasPath(config: ModuleScript, alias: string, value: string, environment?: Environment): Instance {
	const parts = value.split("/");
	const start = parts[0];

	if (start === "@game") return WalkPath(game, parts, 1);

	if (start.sub(1, 1) === "@") {
		// the engine looks the alias up as written, so only a lowercase name matches
		const target = start.sub(2);
		if (target === alias) error(`Alias "@${alias}" points at itself in: ${config.GetFullName()}`, 2);
		return WalkPath(ResolveAlias(config.Parent!, target, environment), parts, 1);
	}

	if ((start === "." || start === "..") && parts.size() > 1) return WalkPath(config.Parent!, parts, 0);

	error(`Invalid alias path "${value}" in: ${config.GetFullName()}`, 2);
}

/**
 * Finds what an alias points at, using the closest .config module above the requiring module that defines it
 * @param root module that is requiring
 * @param alias the alias name, without the @, matched against the lowercase names
 * @param environment Environment handler object, reads each .config module once and listens to it, so editing one reloads the story
 */
function ResolveAlias(root: Instance, alias: string, environment?: Environment): Instance {
	let ancestor = root.Parent;

	while (ancestor !== undefined) {
		const config = ancestor.FindFirstChild(".config");
		if (config !== undefined && config.IsA("ModuleScript")) {
			const aliases = environment ? environment.GetConfigAliases(config) : ReadConfigAliases(config);
			const value = aliases.get(alias);
			if (value === false) error(`Alias "@${alias}" is defined more than once in: ${config.GetFullName()}`, 2);
			if (value !== undefined) return ResolveAliasPath(config, alias, value, environment);
		}
		ancestor = ancestor.Parent;
	}

	error(`Unknown alias "@${alias}" in: ${root}`, 2);
}

export function ResolveStringPath(root: Instance, path: string, environment?: Environment) {
	const parts = path.split("/");
	const start = parts[0].lower();
	let current: Instance;

	if (start === "." || start === "..") {
		current = WalkPath(root.Parent!, parts, 0);
	} else if (start === "@self") {
		current = WalkPath(root, parts, 1);
	} else if (start === "@game") {
		current = WalkPath(game, parts, 1);
	} else if (start.sub(1, 1) === "@") {
		const alias = start.sub(2);
		if (IsReservedAliasName(alias)) {
			error(`Reserved alias "@${alias}" in ${path}: names starting with "rbx" or "roblox" are reserved by Roblox`, 2);
		}
		current = WalkPath(ResolveAlias(root, alias, environment), parts, 1);
	} else {
		error(`Invalid path start: "${parts[0]}" in ${path}`, 2);
	}

	if (current.IsA("ModuleScript") === false) {
		const initFile = current.FindFirstChild("init") ?? current.FindFirstChild("Init");
		if (initFile === undefined) {
			error(`No init file found in: ${current}`, 2);
		}
		current = initFile;
	}

	return current;
}
