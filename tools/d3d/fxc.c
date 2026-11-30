#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
typedef struct ID3DBlobVtbl { void *qi, *addref; ULONG (__stdcall *Release)(void*); void* (__stdcall *GetBufferPointer)(void*); SIZE_T (__stdcall *GetBufferSize)(void*); } ID3DBlobVtbl;
typedef struct { ID3DBlobVtbl *v; } Blob;
typedef HRESULT (WINAPI *D3DCompileFn)(const void*, SIZE_T, const char*, const void*, void*, const char*, const char*, UINT, UINT, Blob**, Blob**);
int main(int argc, char **argv) {
  if (argc < 3) { printf("usage: fxc file profile [flags]\n"); return 2; }
  HMODULE m = LoadLibraryA("d3dcompiler_47.dll");
  if (!m) { printf("no dll\n"); return 2; }
  D3DCompileFn f = (D3DCompileFn)GetProcAddress(m, "D3DCompile");
  FILE *fp = fopen(argv[1], "rb"); fseek(fp, 0, SEEK_END); long n = ftell(fp); fseek(fp, 0, SEEK_SET);
  char *s = malloc(n + 1); fread(s, 1, n, fp); s[n] = 0; fclose(fp);
  UINT flags = argc > 3 ? strtoul(argv[3], 0, 0) : 0;
  Blob *code = 0, *err = 0;
  HRESULT hr = f(s, n, "C:\\fakepath", 0, 0, "main", argv[2], flags, 0, &code, &err);
  printf("hr=0x%08lx\n", (unsigned long)hr);
  if (err) printf("%s\n", (char*)err->v->GetBufferPointer(err));
  return hr ? 1 : 0;
}
