/** A one-line failure beside content that stays on screen, with a way to try again. */
export function InlineRetry({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="status" className="silo-inline-retry">
      <span>{message}</span>
      <button
        type="button"
        onClick={onRetry}
        onKeyDown={(event) => {
          // Keeps Enter on Retry from also selecting a row in a surrounding list.
          if (event.key === 'Enter') event.stopPropagation();
        }}
      >
        Retry
      </button>
    </div>
  );
}
