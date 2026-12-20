export default function App() {
  return (
    <main className="flex h-screen w-screen bg-zinc-950 text-zinc-100">
      <div className="flex flex-1 items-center justify-center border-r border-zinc-800">
        <p className="text-sm text-zinc-500">Aria Live2D viewport</p>
      </div>
      <div className="flex w-full max-w-md flex-col p-6">
        <h1 className="text-lg font-semibold tracking-tight">Aria</h1>
        <p className="mt-1 text-sm text-zinc-400">Initializing companion...</p>
      </div>
    </main>
  );
}
