{
  lib,
  stdenv,
  writeShellApplication,
  coreutils,
  flock,
  git,
  gnugrep,
  openssh,
  rsync,
  sqlite,
  util-linux,
}:
writeShellApplication {
  name = "alma-backup";
  runtimeInputs = [
    coreutils
    git
    gnugrep
    openssh
    rsync
    sqlite
  ]
  ++ (if stdenv.hostPlatform.isLinux then [ util-linux ] else [ flock ]);
  text = builtins.readFile ./alma-backup.sh;
  meta = {
    description = "Back up Alma memories, skills, config, and SQLite database";
    mainProgram = "alma-backup";
    platforms = lib.platforms.unix;
  };
}
