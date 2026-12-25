{
  lib,
  stdenv,
  writeShellApplication,
  coreutils,
  findutils,
  flock,
  git,
  gnugrep,
  jq,
  openssh,
  procps,
  rsync,
  sqlite,
  util-linux,
  zstd,
}:
writeShellApplication {
  name = "alma-backup";
  runtimeInputs = [
    coreutils
    findutils
    git
    gnugrep
    jq
    openssh
    rsync
    sqlite
    zstd
  ]
  ++ (
    if stdenv.hostPlatform.isLinux then
      [
        procps
        util-linux
      ]
    else
      [ flock ]
  );
  text = builtins.readFile ./alma-backup.sh;
  meta = {
    description = "Back up, verify, and restore Alma skills, config, and SQLite database";
    mainProgram = "alma-backup";
    platforms = lib.platforms.unix;
  };
}
