{
  lib,
  fetchFromGitHub,
  python3Packages,
  ffmpeg-headless,
  makeWrapper,
}:
let
  src = ../../apps/speech-bridge;
  project = (builtins.fromTOML (builtins.readFile (src + "/pyproject.toml"))).project;
  ffmpeg = lib.getExe' ffmpeg-headless "ffmpeg";
  # This flake's nixpkgs predates the aiohttp version shared with the Node adapter.
  yarl = python3Packages.yarl.overridePythonAttrs (final: {
    version = "1.25.1";
    src = fetchFromGitHub {
      owner = "aio-libs";
      repo = "yarl";
      tag = "v${final.version}";
      hash = "sha256-cQsVglP3OqaQW95OYPlbWCFTs5p6L5wOzx7QCIqqJ9U=";
    };
  });
  aiohttp = (python3Packages.aiohttp.override { inherit yarl; }).overridePythonAttrs (
    final: previous: {
      version = "3.14.5";
      src = fetchFromGitHub {
        owner = "aio-libs";
        repo = "aiohttp";
        tag = "v${final.version}";
        hash = "sha256-gSxqab8AYJ6PsMP1PYWUxQ8TJ9KtEehoekLD8ziBt+g=";
      };
      patches = [ ];
      postPatch = builtins.replaceStrings [ "setup.cfg" ] [ "pytest.ini" ] previous.postPatch + ''
        # Cython 3.3.0 already declares this constant in reader_c.pxd.
        substituteInPlace aiohttp/_websocket/reader_py.py \
          --replace-fail 'MSG_SIZE_OVERHEAD: Final[int]' 'MSG_SIZE_OVERHEAD'
      '';
    }
  );
in
python3Packages.buildPythonApplication {
  pname = project.name;
  inherit src;
  inherit (project) version;
  pyproject = true;
  build-system = [ python3Packages.setuptools ];
  dependencies = [ aiohttp ];
  nativeBuildInputs = [ makeWrapper ];

  postFixup = ''
    wrapProgram "$out/bin/${project.name}" --add-flags "--ffmpeg ${ffmpeg}"
  '';

  nativeCheckInputs = [ ffmpeg-headless ];
  installCheckPhase = ''
    runHook preInstallCheck
    PYTHONPATH=src:''${PYTHONPATH:-} SPEECH_TEST_FFMPEG=${ffmpeg} python -m unittest discover -s tests -v
    runHook postInstallCheck
  '';
  pythonImportsCheck = [ "harness_speech_bridge.server" ];
  meta.mainProgram = project.name;
}
