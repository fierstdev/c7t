export default function StreamErrorPage(props: { error: unknown; reset: () => void }) {
  return (
    <div role="alert">
      <h2>Stream Lab Recovered</h2>
      <p>{props.error instanceof Error ? props.error.message : String(props.error)}</p>
      <button type="button" onClick={props.reset}>
        Retry
      </button>
    </div>
  );
}
