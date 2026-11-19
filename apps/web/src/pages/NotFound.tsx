/** Unknown paths. */
import { useTitle } from '../hooks.js';
import { Link } from '../router.js';

export function NotFound() {
  useTitle('Not found');
  return (
    <>
      <h1>Page not found</h1>
      <p>
        There is no page at this address. Go to the <Link to="/">start page</Link>.
      </p>
    </>
  );
}
