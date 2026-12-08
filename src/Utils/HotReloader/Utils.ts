import { ScriptEditorService } from "@rbxts/services";

import type { Environment } from "./Environment";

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

	const [sucess, result] = pcall(virtualModule);
	if (sucess) {
		return result as unknown;
	} else {
		throw result;
	}
}

/**
 * Reads the aliases a .config module defines, keyed by their lowercase name
 * @param config the .config module
 * @returns the aliases, or undefined when the module doesn't return a valid config
 */
function ReadConfigAliases(config: ModuleScript) {
	const [chunk] = loadstring(ScriptEditorService.GetEditorSource(config), config.GetFullName());
	if (chunk === undefined) return;

	const [success, result] = pcall(chunk);
	if (!success || !typeIs(result, "table")) return;

	const luau = (result as { luau?: unknown }).luau;
	if (!typeIs(luau, "table")) return;

	const aliases = (luau as { aliases?: unknown }).aliases;
	if (!typeIs(aliases, "table")) return;

	const resolved = new Map<string, string>();
	for (const [name, value] of pairs(aliases as Map<unknown, unknown>)) {
		if (!typeIs(name, "string") || !typeIs(value, "string")) return;
		resolved.set(name.lower(), value);
	}
	return resolved;
}

/**
 * Resolves the path of an alias: "./" and "../" start at the .config module's parent, "@game" at the DataModel,
 * and another alias is looked up in the .config modules above this one
 * @param config the .config module that defines the alias
 * @param alias the alias name, in lowercase
 * @param value the path the alias points at
 * @param environment Environment handler object
 */
function ResolveAliasPath(config: ModuleScript, alias: string, value: string, environment?: Environment) {
	const parts = value.split("/");
	let current: Instance;

	if (parts[0] === "@game") {
		current = game;
	} else if (parts[0].sub(1, 1) === "@") {
		const target = parts[0].sub(2);
		if (target.lower() === alias) error(`Alias "@${alias}" points at itself in: ${config.GetFullName()}`, 2);
		current = ResolveAlias(config.Parent!, target, environment);
	} else if ((parts[0] === "." || parts[0] === "..") && parts.size() > 1) {
		current = config.Parent!;
	} else {
		error(`Invalid alias path "${value}" in: ${config.GetFullName()}`, 2);
	}

	for (let i = parts[0].sub(1, 1) === "@" ? 1 : 0; i < parts.size(); i++) {
		const part = parts[i];

		if (part === "" || part === ".") {
			// do nothing
		} else if (part === "..") {
			let parent = current.Parent;
			if (parent === undefined) error(`No parent found in: ${current}`, 2);
			current = parent;
		} else {
			const child = current.FindFirstChild(part);
			if (child === undefined) error(`Unknown instance ${part} in: ${current}`, 2);
			current = child;
		}
	}

	return current;
}

/**
 * Finds what an alias points at, using the closest .config module above the requiring module that defines it
 * @param root module that is requiring
 * @param alias the alias name, without the @
 * @param environment Environment handler object, listens to every .config module read, so editing one reloads the story
 */
function ResolveAlias(root: Instance, alias: string, environment?: Environment) {
	const name = alias.lower();
	let ancestor = root.Parent;

	while (ancestor !== undefined) {
		const config = ancestor.FindFirstChild(".config");
		if (config !== undefined && config.IsA("ModuleScript")) {
			environment?.ListenDependency(config);
			const value = ReadConfigAliases(config)?.get(name);
			if (value !== undefined) return ResolveAliasPath(config, name, value, environment);
		}
		ancestor = ancestor.Parent;
	}

	error(`Unknown alias "@${alias}" in: ${root}`, 2);
}

export function ResolveStringPath(root: Instance, path: string, environment?: Environment) {
	const parts = path.split("/");
	let current: Instance = root.Parent!;

	if (parts.size() === 0) error(`Invalid relative path: ${path}`, 2);
	if (parts[0] !== "." && parts[0] !== ".." && parts[0].sub(1, 1) !== "@") {
		error(`Invalid path start: "${parts[0]}" in ${path}`, 2);
	}

	for (let i = 0; i < parts.size(); i++) {
		const part = parts[i];
		if (part === "") {
			error(`Double slashes are not allowed in path: ${path}`, 2);
		}

		if (part === "..") {
			let parent = current.Parent;
			if (parent === undefined) error(`No parent found in: ${current}`, 2);
			current = parent;
		} else if (part === ".") {
			// do nothing
		} else if (part === "@self") {
			current = root;
		} else if (part === "@game") {
			current = game;
		} else if (i === 0 && part.sub(1, 1) === "@") {
			current = ResolveAlias(root, part.sub(2), environment);
		} else {
			const child = current.FindFirstChild(part);
			if (child === undefined) error(`Unknown script ${part} in: ${current}`, 2);
			current = child;
		}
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
