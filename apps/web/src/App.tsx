/** Routes to pages inside the shared layout. */
import { Layout } from './components/Layout.js';
import { AgentsPage } from './pages/AgentsPage.js';
import { AgentWalletGuide } from './pages/AgentWalletGuide.js';
import { BrandPage } from './pages/BrandPage.js';
import { BuildPage } from './pages/BuildPage.js';
import { ClosePage } from './pages/ClosePage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { InitPage } from './pages/InitPage.js';
import { Landing } from './pages/Landing.js';
import { LinePage } from './pages/LinePage.js';
import { NotFound } from './pages/NotFound.js';
import { SellersPage } from './pages/SellersPage.js';
import { StandingPage } from './pages/StandingPage.js';
import { StatementPage } from './pages/StatementPage.js';
import { VerifyPage } from './pages/VerifyPage.js';
import { matchRoute, RouterProvider, useRouter } from './router.js';
import { type Services, ServicesProvider } from './services.js';

function Routes() {
  const { location } = useRouter();
  const route = matchRoute(location.pathname);
  switch (route.name) {
    case 'home':
      return <Landing />;
    case 'line':
      return <LinePage key={route.agent} agent={route.agent} hash={location.hash} />;
    case 'close':
      return <ClosePage key={route.lineId} lineId={route.lineId} />;
    case 'init':
      return <InitPage hash={location.hash} />;
    case 'dashboard':
      return <DashboardPage />;
    case 'agents':
      return <AgentsPage />;
    case 'standing':
      return <StandingPage standingKey={route.key} />;
    case 'verify':
      return <VerifyPage key={route.run ?? ''} run={route.run ?? null} />;
    case 'build':
      return <BuildPage />;
    case 'agentWalletGuide':
      return <AgentWalletGuide />;
    case 'statement':
      return <StatementPage key={route.lineId} lineId={route.lineId} />;
    case 'sellers':
      return <SellersPage />;
    case 'brand':
      return <BrandPage />;
    case 'notFound':
      return <NotFound />;
  }
}

export function App({ services }: { services: Services }) {
  return (
    <ServicesProvider services={services}>
      <RouterProvider>
        <Layout>
          <Routes />
        </Layout>
      </RouterProvider>
    </ServicesProvider>
  );
}
