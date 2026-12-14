set -euo pipefail
umask 077
export DOTNET_EnableDiagnostics=0
root=/opt/lxbot/artifacts
dotnet="$root/dotnet/dotnet"
compiler="$root/microsoft-net-compilers-toolset/tasks/netcore/bincore/csc.dll"
output=$(mktemp -d)
cp "$root"/{steamkit2,system-io-hashing}/lib/net10.0/*.dll \
  "$root"/{protobuf-net,protobuf-net-core}/lib/net8.0/*.dll \
  "$root"/zstdsharp-port/lib/net9.0/*.dll "$output/"
references=()
for library in "$root"/dotnet/shared/Microsoft.NETCore.App/10.*/*.dll "$output"/*.dll; do
  references+=("-r:$library")
done
"$dotnet" "$compiler" -nologo -noconfig -nostdlib -nullable:enable -target:exe \
  -out:"$output/Client.dll" "${references[@]}" *.cs
cp Client.runtimeconfig.json "$output/"
exec "$dotnet" "$output/Client.dll" "$@"
