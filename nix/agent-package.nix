{
  lib,
  buildNpmPackage,
  importNpmLock,
  nodejs_24,
  makeWrapper,
}:

buildNpmPackage {
  pname = "x-nix-agent";
  version = (lib.importJSON ../package.json).version;

  src = lib.fileset.toSource {
    root = ../src;
    fileset = lib.fileset.unions [
      ../src/agent
      ../src/shared
    ];
  };

  nodejs = nodejs_24;
  # The agent has its own package.json in src/agent, on the X-App agent package alone, so a host gets none of the
  # server's or the pages' dependencies. Read from its package-lock.json, so there is no deps hash to keep in step.
  npmRoot = "agent";
  npmDeps = importNpmLock { npmRoot = ../src/agent; };
  npmConfigHook = importNpmLock.npmConfigHook;

  nativeBuildInputs = [ makeWrapper ];

  # The agent runs its .ts files as they are, so there is nothing to build.
  dontNpmBuild = true;

  # Node will not run .ts files from under a node_modules folder, so the agent lives in lib/x-nix-agent.
  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/x-nix-agent/src
    cp -r agent/node_modules $out/lib/x-nix-agent/
    # The agent reports its version from this package.json, which is the root package.json's, as the package's is.
    ${lib.getExe nodejs_24} -e '
      const [from, to, version] = process.argv.slice(1);
      const fs = require("node:fs");
      fs.writeFileSync(to, JSON.stringify({ ...JSON.parse(fs.readFileSync(from, "utf8")), version }, null, 2) + "\n");
    ' agent/package.json $out/lib/x-nix-agent/package.json "$version"
    cp -r agent shared $out/lib/x-nix-agent/src/
    rm -rf $out/lib/x-nix-agent/src/agent/node_modules

    makeWrapper ${lib.getExe nodejs_24} $out/bin/x-nix-agent \
      --add-flags $out/lib/x-nix-agent/src/agent/main.ts

    runHook postInstall
  '';

  meta = {
    description = "The X-Nix agent, which reads, builds and switches a NixOS host for the X-Nix server";
    license = lib.licenses.gpl3Plus;
    mainProgram = "x-nix-agent";
  };
}
